// Minimal Linux in a SolidRT window: TinyEMU (riscv64, wasm cartridge) boots
// a real kernel + BusyBox rootfs; the guest tty renders through the GPU cell
// grid in terminal.tsx (font atlas + one shader pass).
//
// This file is the host side only - boot the VM, hand the terminal its byte
// stream, feed keystrokes back. Everything about how the terminal looks and
// behaves lives in terminal.tsx and term.ts.

import { createMemo, onSettled } from "solid-js";
import { render, createSignal, windowSize, untrack } from "@solidrt/core";

import { registerDebug } from "sol:dev";

import { bootLinux, loadImages, type ForwardRule, type VMImages } from "./vm";

// Host port -> guest port, see LinuxTerminal.
const FORWARDS: ForwardRule[] = [{ hostPort: 8080, guestPort: 80 }];
import { Terminal, type TerminalHandle } from "./terminal";
import {
  AtlasBuilder,
  loadAtlasData,
  saveAtlasData,
  atlasToTexture,
  type Atlas,
  type AtlasData,
} from "./atlas";

function LinuxTerminal(props: { atlas: Atlas; images: VMImages }) {
  // Assigned synchronously by <Terminal>'s onReady, which runs during its
  // setup - well before the VM callbacks below can fire (they only run from
  // step() and from async socket completions).
  let term!: TerminalHandle;

  let vm = bootLinux(
    untrack(() => props.images),
    {
      onOutput: (bytes) => term.write(bytes),
      // Silent network I/O (a TLS handshake) produces no console output; nudge
      // the frame loop so the guest gets stepped promptly. See vm.ts onWake.
      onWake: () => term.wake(),
    },
  );

  // Dev-only console access for the MCP tools: `type` feeds bytes to the
  // guest tty ("\n" to run), `read` returns the visible screen as text.
  registerDebug("type", (args?: { text?: string }) => {
    if (args?.text) vm.input(args.text);
  });
  registerDebug("read", () => term.read());

  // Port forwards, localhost only: a server in the guest on port 80 is
  // http://localhost:8080 in a browser on this machine. Released on dispose,
  // so a reload can bind the port again.
  onSettled(() => {
    let listeners: { close(): void }[] = [];
    let disposed = false;
    for (let rule of FORWARDS) {
      vm.forward(rule)
        .then((l) => (disposed ? l.close() : listeners.push(l)))
        .catch((e) =>
          console.log(`[net] forward :${rule.hostPort} -> guest :${rule.guestPort} failed: ${e}`),
        );
    }
    return () => {
      disposed = true;
      for (let l of listeners) l.close();
    };
  });

  return (
    <Terminal
      atlas={props.atlas}
      onReady={(t) => (term = t)}
      onInput={(data) => vm.input(data)}
      // Fires on mount too, so the guest learns its winsize once and then on
      // every change. The VM keeps running across resizes - no reboot.
      onResize={(cols, rows) => vm.resize(cols, rows)}
      // Drive the VM from the terminal's frame loop, ahead of its repaint
      // check, so output produced here lands on screen the same frame. While
      // the guest is busy give it most of the frame in bounded slices; when it
      // sleeps (delay > 0) this costs almost nothing. A static terminal
      // renders in well under a millisecond, so a large step budget is safe.
      // The returned sleep hint is when the VM next needs stepping: 0 means
      // next frame, otherwise the terminal arms a timer and the app sits
      // idle until it fires (or input/network wakes it sooner).
      onFrame={() => {
        let t0 = Date.now();
        let delay = 0;
        do {
          delay = vm.step(2_000_000);
        } while (delay === 0 && Date.now() - t0 < 14);
        // The cartridge caps the hint at 10 ms (MAX_SLEEP_TIME in vm.c);
        // -1 means no machine, so nothing to step.
        return delay < 0 ? undefined : delay;
      }}
    />
  );
}

function App() {
  let [atlas, setAtlas] = createSignal<Atlas | undefined>(undefined);
  // Bake the atlas only when the cache lookup comes up empty; this flips true
  // to mount the builder, and back to nothing once it hands the atlas over.
  let [building, setBuilding] = createSignal(false);
  // The VM images live in assets/ as storage files; fetch them while the
  // atlas loads or bakes.
  let [images, setImages] = createSignal<VMImages | undefined>(undefined);
  loadImages()
    .then(setImages)
    .catch((e) => console.log(`[vm] asset load failed: ${e}`));

  // Prefer the on-disk atlas; only fall back to baking (via AtlasBuilder) when
  // it is missing or unreadable. Baking needs the render tree, so it cannot
  // happen here - flip `building` and let the builder call back.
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

  // Boot only once the images arrived and the window has a real size; the
  // memo keeps later resizes from remounting (and thus rebooting) the VM.
  let ready = createMemo(
    () => !!atlas() && !!images() && windowSize().width > 0,
  );

  return (
    <window alignItems="center" justifyContent="center">
      <rect detached color="#05070a" />
      {atlas() ? (
        ready() ? (
          <LinuxTerminal atlas={atlas()!} images={images()!} />
        ) : undefined
      ) : building() ? (
        <AtlasBuilder onReady={onBaked} />
      ) : undefined}
    </window>
  );
}

render(() => <App />);
