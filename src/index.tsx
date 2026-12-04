// Minimal Linux in a SolidRT window: TinyEMU (riscv64, wasm cartridge) boots
// a real kernel + BusyBox rootfs; the guest tty renders through the GPU cell
// grid in terminal.tsx (font atlas + one shader pass).
//
// This file is the host side only - boot the VM, hand the terminal its byte
// stream, feed keystrokes back. Everything about how the terminal looks and
// behaves lives in terminal.tsx and term.ts.

import { createMemo, onCleanup, onSettled } from "solid-js";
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

  // The VM runs on its own timer, not on the frame loop: the guest sleeps
  // 10 ms at a time while idle (MAX_SLEEP_TIME in vm.c), and a frame
  // requested that often is run and presented by the runtime even when it
  // draws nothing. Stepping from a timer keeps an idle guest off the GPU;
  // a frame happens only when the guest writes to the console.
  let timer: ReturnType<typeof setTimeout> | undefined;
  let runVm = () => {
    timer = undefined;
    // While the guest is busy give it most of a frame's worth of time in
    // bounded slices, then yield so input and painting get their turn.
    let t0 = Date.now();
    let delay = 0;
    do {
      delay = vm.step(2_000_000);
    } while (delay === 0 && Date.now() - t0 < 14);
    // delay: 0 = more work pending, > 0 = asleep for that long (or until
    // input), -1 = no machine.
    if (delay >= 0) timer = setTimeout(runVm, delay);
  };
  // Step soon: input arrived or a socket has data for the guest.
  let kick = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(runVm, 0);
  };
  onCleanup(() => timer !== undefined && clearTimeout(timer));

  let vm = bootLinux(
    untrack(() => props.images),
    {
      onOutput: (bytes) => term.write(bytes),
      // Silent network I/O (a TLS handshake) produces no console output; step
      // the guest promptly anyway. See vm.ts onWake.
      onWake: kick,
    },
  );

  kick(); // start the machine

  // Dev-only console access for the MCP tools: `type` feeds bytes to the
  // guest tty ("\n" to run), `read` returns the visible screen as text.
  registerDebug("type", (args?: { text?: string }) => {
    if (args?.text) {
      vm.input(args.text);
      kick();
    }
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
      onInput={(data) => {
        vm.input(data);
        kick();
      }}
      // Fires on mount too, so the guest learns its winsize once and then on
      // every change. The VM keeps running across resizes - no reboot.
      onResize={(cols, rows) => vm.resize(cols, rows)}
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
    <window alignItems="center" justifyContent="center" title="Solinux">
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
