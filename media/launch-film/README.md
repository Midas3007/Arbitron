# Arbitron launch film

A 50 s teaser in two cuts: 16:9 (1920×1080) and 9:16 (1080×1920). Everything is made in code. There is no stock footage and no generated imagery.

**The story.** It opens on one red point of light, the apex of the logo. That point is the eye of a line-art android. The camera dives into the eye, where a watch movement checks routes. It dives again into the pupil, where two pools hold water at two levels. A trade loop, drawn like the logo, evens them out. Pulling back, the ring of Aave borrowers shows a liquidation. The android then folds into the logo.

| File | What it is |
|---|---|
| `film.html` | The picture. `draw(t)` is deterministic and uses seeded randomness. Use `?aspect=wide` or `?aspect=tall`. |
| `render.mjs` | Renders frames with Playwright and Chromium, then pipes them to ffmpeg (H.264, 30 fps). |
| `score.py` | The original score (numpy/scipy). It goes from D minor to D major and is timed to the picture. |
| `mux.sh` | Adds the score to each cut, normalised to −16 LUFS / −1.5 dBTP with AAC audio. |

To re-render:

```bash
export NODE_PATH=$(npm root -g)
node render.mjs stills wide 5,15,24,47     # check stills first
node render.mjs video wide & node render.mjs video tall & wait
python3 score.py && ./mux.sh
node render.mjs poster wide 47.5 && node render.mjs poster tall 47.5
```

**Numbers on screen.** These come from the dry-run logs of 11 Dec 2026:
- 112 pools (Base 66, Arbitrum 46);
- 6,210 routes (4,638 + 1,572);
- 32,020 Aave borrowers (18,262 + 13,758);
- 0.14 s head age;
- block 69,016,760.

The pool prices and the $4.12 profit are illustrations, and they are labelled as such on screen. To update the numbers, edit `CAPS` and `drawHud` in `film.html`, then re-render.
