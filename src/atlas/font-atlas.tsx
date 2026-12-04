// The atlas's lifecycle, the one entry point the app needs: use the on-disk
// cache when it is there, otherwise bake the atlas and write it to the cache
// for the next launch.
//
// Baking needs the render tree (it snapshots mounted glyph cells), so this
// hands back a <Baker> to mount alongside the app. It renders nothing unless
// the cache came up empty, and nothing again once the bake has finished.

import { Show } from "solid-js";
import { createSignal, type Element } from "@solidrt/core";

import { AtlasBuilder } from "./bake";
import {
  atlasToTexture,
  loadAtlasData,
  saveAtlasData,
  type Atlas,
  type AtlasData,
} from "./cache";

export type FontAtlas = {
  // The uploaded atlas, or undefined while it loads or bakes.
  atlas: () => Atlas | undefined;
  // Mount this anywhere in the window; it renders the bake while one runs.
  Baker: () => Element;
};

// Call from a component body: the cache read starts at once.
export function createFontAtlas(): FontAtlas {
  let [atlas, setAtlas] = createSignal<Atlas | undefined>(undefined);
  let [building, setBuilding] = createSignal(false);

  loadAtlasData()
    .then((d) => (d ? setAtlas(atlasToTexture(d)) : setBuilding(true)))
    .catch((e) => {
      console.log(`[atlas] cache load failed, rebaking: ${e}`);
      setBuilding(true);
    });

  // Persist the freshly baked atlas for next launch, then use it this run.
  let onBaked = (d: AtlasData) => {
    setBuilding(false);
    saveAtlasData(d).catch((e) =>
      console.log(`[atlas] cache write failed: ${e}`),
    );
    setAtlas(atlasToTexture(d));
  };

  return {
    atlas,
    Baker: () => (
      <Show when={building()}>
        <AtlasBuilder onReady={onBaked} />
      </Show>
    ),
  };
}
