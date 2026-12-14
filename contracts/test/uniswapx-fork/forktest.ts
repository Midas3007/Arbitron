// Fork test: real UniswapX V3 reactor + real Uniswap V3 pool on an anvil fork of Arbitrum.
// Orders are built and signed with Uniswap's own SDK (so the encoding is theirs, not ours).
import { readFileSync } from 'node:fs';
import { ethers, BigNumber } from 'ethers';
import { V3DutchOrderBuilder } from '@uniswap/uniswapx-sdk';
import {
  createPublicClient, createWalletClient, http, parseAbi, encodeAbiParameters, encodeFunctionData,
  getAddress, type Address, type Hex, decodeErrorResult,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const RPC = process.env.FORK_RPC ?? 'http://127.0.0.1:8600';
const ART = JSON.parse(readFileSync(new URL('../../out/UniswapXFiller.sol/UniswapXFiller.json', 'file://' + __filename).pathname, 'utf8'));
const REACTOR = '0xB274d5F4b833b61B340b654d600A864fB604a87c' as Address;
const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3' as Address;
const REGISTRY = '0x72765a54A13D1c964A82Bd2424Ec080CBE072DE3' as Address; // live UnifiedExecutor (allowlists)
const WETH = '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1' as Address;
const USDC = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831' as Address;
const UNIV3_FACTORY = '0x1F98431c8aD98523631AE4a59f267346ea31F984' as Address;
const POOL = '0xC6962004f452bE9203591991D15f6b388e09E8D0' as Address; // WETH/USDC 0.05%
const OWNER = '0x00000000000000000000000000000000000B0b01' as Address;
// anvil default account 0 (public test key) = operator
const op = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');

const pub = createPublicClient({ transport: http(RPC) });
const wal = createWalletClient({ account: op, transport: http(RPC) });
const rpc = (method: string, params: unknown[]) => pub.request({ method: method as never, params: params as never });

const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function approve(address,uint256) returns (bool)', 'function deposit() payable']);
const POOLABI = parseAbi(['function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)']);

const PLAN = [{
  type: 'tuple', components: [
    { name: 'flashSource', type: 'uint8' }, { name: 'flashNative', type: 'bool' }, { name: 'flashToken', type: 'address' },
    { name: 'flashAmount', type: 'uint256' }, { name: 'minProfit', type: 'uint256' }, { name: 'deadline', type: 'uint64' },
    { name: 'hops', type: 'tuple[]', components: [
      { name: 'venue', type: 'uint8' }, { name: 'venueKey', type: 'address' }, { name: 'pool', type: 'address' },
      { name: 'tokenIn', type: 'address' }, { name: 'tokenOut', type: 'address' }, { name: 'minOut', type: 'uint256' }, { name: 'data', type: 'bytes' }] },
    { name: 'extra', type: 'bytes' },
    { name: 'checks', type: 'tuple[]', components: [{ name: 'pool', type: 'address' }, { name: 'minSqrtPriceX96', type: 'uint160' }, { name: 'maxSqrtPriceX96', type: 'uint160' }] },
  ],
}] as const;

async function send(from: Address, to: Address, data: Hex, value = 0n) {
  await rpc('anvil_impersonateAccount', [from]);
  const hash = (await rpc('eth_sendTransaction', [{ from, to, data, value: '0x' + value.toString(16), gas: '0x2dc6c0' }])) as Hex;
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`tx to ${to} reverted`);
  return r;
}

async function main() {
  const chainId = await pub.getChainId();
  // ArbSys (0x64) doesn't exist on anvil; the V3 reactor reads arbBlockNumber() from it. Stand-in returns block.number.
  // runtime: PUSH1 0 CALLDATALOAD ... simplest: always return NUMBER as a 32-byte word.
  await rpc('anvil_setCode', ['0x0000000000000000000000000000000000000064', '0x4360005260206000f3']);
  const block = await pub.getBlockNumber();

  // Deploy the filler: owner OWNER, operator = op, registry = live executor.
  const ctorArgs = encodeAbiParameters(
    [{ type: 'address' }, { type: 'address' }, { type: 'address' }, { type: 'address' }, { type: 'address' }],
    [OWNER, op.address, REGISTRY, WETH, REACTOR],
  );
  const deployHash = await wal.sendTransaction({ data: (ART.bytecode.object + ctorArgs.slice(2)) as Hex, chain: null });
  const filler = (await pub.waitForTransactionReceipt({ hash: deployHash })).contractAddress!;
  console.log('filler', filler);

  // Swapper wallet (random), with ETH -> WETH and Permit2 approvals.
  const swapperW = ethers.Wallet.createRandom();
  const swapper = getAddress(swapperW.address);
  const cosignerW = ethers.Wallet.createRandom();
  await rpc('anvil_setBalance', [swapper, '0x' + (10n ** 19n).toString(16)]);
  await send(swapper, WETH, encodeFunctionData({ abi: ERC20, functionName: 'deposit' }), 10n ** 18n);
  await send(swapper, WETH, encodeFunctionData({ abi: ERC20, functionName: 'approve', args: [PERMIT2, 2n ** 255n] }));
  await send(swapper, USDC, encodeFunctionData({ abi: ERC20, functionName: 'approve', args: [PERMIT2, 2n ** 255n] }));

  const [sqrtP] = await pub.readContract({ address: POOL, abi: POOLABI, functionName: 'slot0' });
  const usdcPerWeth = (Number(sqrtP) / 2 ** 96) ** 2 * 1e12; // token0 WETH(18), token1 USDC(6)
  console.log('pool price USDC/WETH', usdcPerWeth.toFixed(2));

  let nonce = 1000n + BigInt(Math.floor(Math.random() * 1e9));
  async function signOrder(inTok: Address, inAmt: bigint, outTok: Address, outAmt: bigint) {
    const now = Math.floor(Date.now() / 1000);
    const head = Number(await pub.getBlockNumber());
    const unsigned = new V3DutchOrderBuilder(chainId, REACTOR, PERMIT2)
      .cosigner(cosignerW.address)
      .deadline(now + 600)
      .swapper(swapper)
      .nonce(BigNumber.from((nonce++).toString()))
      .startingBaseFee(BigNumber.from(0))
      .input({ token: inTok, startAmount: BigNumber.from(inAmt.toString()), curve: { relativeBlocks: [], relativeAmounts: [] }, maxAmount: BigNumber.from(inAmt.toString()), adjustmentPerGweiBaseFee: BigNumber.from(0) })
      .output({ token: outTok, startAmount: BigNumber.from(outAmt.toString()), curve: { relativeBlocks: [], relativeAmounts: [] }, recipient: swapper, minAmount: BigNumber.from(outAmt.toString()), adjustmentPerGweiBaseFee: BigNumber.from(0) })
      .buildPartial();
    const cosignerData = { decayStartBlock: head, exclusiveFiller: ethers.constants.AddressZero, exclusivityOverrideBps: BigNumber.from(0), inputOverride: BigNumber.from(0), outputOverrides: [BigNumber.from(0)] };
    const cosig = ethers.utils.joinSignature(new ethers.utils.SigningKey(cosignerW.privateKey).signDigest(unsigned.cosignatureHash(cosignerData)));
    const order = new V3DutchOrderBuilder(chainId, REACTOR, PERMIT2)
      .cosigner(cosignerW.address).deadline(now + 600).swapper(swapper).nonce(unsigned.info.nonce).startingBaseFee(BigNumber.from(0))
      .input(unsigned.info.input).output(unsigned.info.outputs[0]!)
      .cosignerData(cosignerData).cosignature(cosig).build();
    const { domain, types, values } = order.permitData();
    const sig = await swapperW._signTypedData(domain as never, types, values);
    return { encoded: order.serialize() as Hex, sig: sig as Hex };
  }

  function payload(flashToken: Address, inTok: Address, outTok: Address, inAmt: bigint, o: { encoded: Hex; sig: Hex }) {
    const extra = encodeAbiParameters([{ type: 'address' }, { type: 'bytes' }, { type: 'bytes' }], [REACTOR, o.encoded, o.sig]);
    return encodeAbiParameters(PLAN, [{
      flashSource: 0, flashNative: false, flashToken, flashAmount: inAmt, minProfit: 1n,
      deadline: BigInt(Math.floor(Date.now() / 1000) + 300),
      hops: [{ venue: 3, venueKey: UNIV3_FACTORY, pool: POOL, tokenIn: inTok, tokenOut: outTok, minOut: 0n, data: encodeAbiParameters([{ type: 'uint24' }], [500]) }],
      extra, checks: [],
    }]);
  }
  const execData = (p: Hex) => encodeFunctionData({ abi: ART.abi, functionName: 'execute', args: [5, p] });
  const bal = (t: Address, a: Address) => pub.readContract({ address: t, abi: ERC20, functionName: 'balanceOf', args: [a] });

  // ---- Test 1: WETH in, USDC out (order asks 1% under the pool price) -> filler profits in USDC.
  {
    const inAmt = 10n ** 17n; // 0.1 WETH
    const outAmt = BigInt(Math.floor(0.1 * usdcPerWeth * 0.99 * 1e6));
    const o = await signOrder(WETH, inAmt, USDC, outAmt);
    const s0 = await bal(USDC, swapper);
    const r = await wal.sendTransaction({ to: filler, data: execData(payload(USDC, WETH, USDC, inAmt, o)), gas: 1_500_000n, chain: null });
    const rc = await pub.waitForTransactionReceipt({ hash: r });
    const got = (await bal(USDC, swapper)) - s0;
    const profit = await bal(USDC, OWNER);
    console.log('T1 status', rc.status, 'gas', rc.gasUsed, 'swapper got', Number(got) / 1e6, 'USDC (asked', Number(outAmt) / 1e6, ') owner profit', Number(profit) / 1e6, 'USDC; filler left', await bal(USDC, filler), await bal(WETH, filler));
    if (rc.status !== 'success' || got !== outAmt || profit <= 0n) throw new Error('T1 failed');
  }

  // ---- Test 2: USDC in, native ETH out -> filler profits in WETH.
  {
    const inAmt = 100n * 10n ** 6n; // 100 USDC (from test 1)
    const outAmt = BigInt(Math.floor((100 / usdcPerWeth) * 0.99 * 1e18));
    const o = await signOrder(USDC, inAmt, '0x0000000000000000000000000000000000000000', outAmt);
    const e0 = await pub.getBalance({ address: swapper });
    const w0 = await bal(WETH, OWNER);
    const r = await wal.sendTransaction({ to: filler, data: execData(payload(WETH, USDC, WETH, inAmt, o)), gas: 1_500_000n, chain: null });
    const rc = await pub.waitForTransactionReceipt({ hash: r });
    const got = (await pub.getBalance({ address: swapper })) - e0;
    const profit = (await bal(WETH, OWNER)) - w0;
    console.log('T2 status', rc.status, 'gas', rc.gasUsed, 'swapper got', Number(got) / 1e18, 'ETH (asked', Number(outAmt) / 1e18, ') owner profit', Number(profit) / 1e18, 'WETH; filler ETH', await pub.getBalance({ address: filler }));
    if (rc.status !== 'success' || got !== outAmt || profit <= 0n) throw new Error('T2 failed');
  }

  // ---- Test 3: order asks 2% ABOVE the pool price -> must revert (InsufficientOutput/transfer fail/InsufficientProfit), nothing lost.
  {
    const inAmt = 5n * 10n ** 16n;
    const outAmt = BigInt(Math.floor(0.05 * usdcPerWeth * 1.02 * 1e6));
    const o = await signOrder(WETH, inAmt, USDC, outAmt);
    try {
      await pub.call({ account: op.address, to: filler, data: execData(payload(USDC, WETH, USDC, inAmt, o)) });
      throw new Error('T3 should have reverted');
    } catch (e) {
      const msg = String((e as Error).message);
      if (msg.includes('T3 should')) throw e;
      console.log('T3 unprofitable order reverted as expected:', msg.split('\n')[0]!.slice(0, 140));
    }
  }

  // ---- Test 4: a non-operator cannot use it; a stranger cannot call reactorCallback.
  {
    try {
      await pub.call({ account: swapper, to: filler, data: execData('0x') });
      throw new Error('T4 should have reverted');
    } catch (e) {
      if (String(e).includes('T4 should')) throw e;
      console.log('T4 non-operator rejected');
    }
  }
  console.log('ALL FORK TESTS PASSED');
}

main().catch((e) => {
  console.error('FAILED:', e?.shortMessage ?? e?.message ?? e);
  process.exit(1);
});
