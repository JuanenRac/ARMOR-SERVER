// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
import assert from "node:assert/strict";
import test from "node:test";
import { startServer } from "./helpers.js";

test("a periodic check that keeps failing does not stop the ones after it", async () => {
  const running = await startServer();
  try {
    let later = 0;
    running.app.context.escalator.tick = () => { throw new Error("always"); };
    running.app.context.armingModes.tick = () => { later += 1; };
    for (let index = 0; index < 100 && later === 0; index += 1) await new Promise(resolve => setTimeout(resolve, 100));
    assert.ok(later > 0, "the check further down the list still runs");
  } finally { await running.stop(); }
});
