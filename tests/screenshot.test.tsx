// The README's screenshot: the start screen on a 1080 x 2400 phone (360 x 800
// points at display scale 3), once the guest's shell prompt is up. SolidRT
// draws the same pixels on every device, so a headless capture is what the
// phone shows.
//
// It runs only when given an output path, so `bun run test` does not boot
// Linux (sol test runs a file in tests/ with the project root as its
// folder, which the app needs for its assets). Run:
//
//   bun run sol test tests/screenshot.test.tsx -- "$PWD/docs/screenshot.png"

import { test } from "@solidrt/test";
import { encodeImage } from "flux:image";
import { file } from "flux:fs";
import { argv } from "flux:process";

const PROMPT = "alpine:~#";

test(
  "screenshot",
  async (app) => {
    let out = argv[0];
    if (!out) return;

    let root = await app.load(() => import("../src/index"));

    // Boot until the prompt is on screen; the guest then sleeps, so the app
    // comes to rest.
    for (let i = 0; ; i++) {
      await app.settle({ maxMs: 60_000 });
      let screen = String(await app.debug("read"));
      if (screen.includes(PROMPT)) break;
      if (i === 20) throw new Error(`no prompt after boot:\n${screen}`);
      await app.advance(1000);
    }

    let png = encodeImage(root.pixels());
    await file(out).write(png);
    console.log(`wrote ${out} (${png.length} bytes)`);
  },
  { size: [360, 800], scale: 3 },
);
