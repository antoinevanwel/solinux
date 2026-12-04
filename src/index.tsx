// Minimal Linux in a SolidRT window: TinyEMU (riscv64, wasm cartridge) boots
// a real kernel + BusyBox rootfs; the guest tty renders through the GPU cell
// grid in terminal/ (glyphs from atlas/ + one shader pass).
//
// This file is wiring only - boot the VM (vm/), hand the terminal its byte
// stream, feed keystrokes back.

import { createMemo, onCleanup, onSettled } from "solid-js";
import { render, createSignal, windowSize, untrack } from "@solidrt/core";
import { platform } from "flux:process";

import { registerDebug } from "sol:dev";

import { bootLinux, loadImages, type ForwardRule, type VMImages } from "./vm/vm";
import { Terminal, screenInsets, type TerminalHandle } from "./terminal/terminal";
import { WINDOW_BG } from "./terminal/theme";

// Port forwards, localhost only: a server in the guest on port 80 is
// http://localhost:8080 in a browser on this machine.
const FORWARDS: ForwardRule[] = [{ hostPort: 8080, guestPort: 80 }];

function LinuxTerminal(props: { images: VMImages }) {
  // Assigned synchronously by <Terminal>'s onReady, which runs during its
  // setup - well before the VM's output can arrive (it only runs from the
  // VM's timer).
  let term!: TerminalHandle;

  let vm = bootLinux(untrack(() => props.images), {
    onOutput: (bytes) => term.write(bytes),
  });
  onCleanup(() => vm.stop());

  // Dev-only console access for the MCP tools: `type` feeds bytes to the
  // guest tty ("\n" to run), `read` returns the visible screen as text.
  registerDebug("type", (args?: { text?: string }) => {
    if (args?.text) vm.input(args.text);
  });
  registerDebug("read", () => term.read());

  // Released on dispose, so a reload can bind the ports again.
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
      onReady={(t) => (term = t)}
      onInput={(data) => vm.input(data)}
      // Fires on mount too, so the guest learns its winsize once and then on
      // every change. The VM keeps running across resizes - no reboot.
      onResize={(cols, rows) => vm.resize(cols, rows)}
    />
  );
}

function App() {
  // The VM images live in assets/ as storage files.
  let [images, setImages] = createSignal<VMImages | undefined>(undefined);
  loadImages()
    .then(setImages)
    .catch((e) => console.log(`[vm] asset load failed: ${e}`));

  // Boot only once the images arrived and the window has a real size; the
  // memo keeps later resizes from remounting (and thus rebooting) the VM.
  let ready = createMemo(() => !!images() && windowSize().width > 0);

  return (
    // On a phone or tablet the terminal takes the whole screen, status and
    // navigation bars hidden. The padding keeps the grid, which centers in
    // what is left, clear of a camera cutout or rounded corners.
    <window
      fullscreen={platform === "android"}
      alignItems="center"
      justifyContent="center"
      paddingTop={screenInsets().top}
      paddingRight={screenInsets().right}
      paddingBottom={screenInsets().bottom}
      paddingLeft={screenInsets().left}
      title="Solinux"
    >
      <rect detached color={WINDOW_BG} />
      {ready() ? (
        <LinuxTerminal images={images()!} />
      ) : undefined}
    </window>
  );
}

render(() => <App />);
