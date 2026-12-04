// Keydown translation on its own: which keys become which tty bytes, and
// which keep bubbling.

import { test, expect } from "flux:test"
import { isPasteChord, keyBytes, zoomChord, type KeyLike } from "../src/terminal/keys"

let key = (k: string, mods: Partial<KeyLike> = {}): KeyLike => ({
  key: k,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  metaKey: false,
  ...mods,
})

test("named keys send their xterm sequences", () => {
  expect(keyBytes(key("Enter"), false)).toBe("\r")
  expect(keyBytes(key("Backspace"), false)).toBe("\x7f")
  expect(keyBytes(key("Delete"), false)).toBe("\x1b[3~")
})

test("cursor keys switch to SS3 in application cursor mode", () => {
  expect(keyBytes(key("ArrowUp"), false)).toBe("\x1b[A")
  expect(keyBytes(key("ArrowUp"), true)).toBe("\x1bOA")
  expect(keyBytes(key("End"), true)).toBe("\x1bOF")
})

test("Ctrl chords send control bytes, Alt chords an ESC prefix", () => {
  expect(keyBytes(key("c", { ctrlKey: true }), false)).toEqual(new Uint8Array([3]))
  expect(keyBytes(key(" ", { ctrlKey: true }), false)).toEqual(new Uint8Array([0]))
  expect(keyBytes(key("b", { altKey: true }), false)).toBe("\x1bb")
})

test("plain printables and untranslated keys are left alone", () => {
  expect(keyBytes(key("a"), false)).toBeUndefined()
  expect(keyBytes(key("F5"), false)).toBeUndefined()
})

test("paste chords: Ctrl+Shift+V, Shift+Insert, Cmd+V - but not Ctrl+V", () => {
  expect(isPasteChord(key("V", { ctrlKey: true, shiftKey: true }))).toBe(true)
  expect(isPasteChord(key("Insert", { shiftKey: true }))).toBe(true)
  expect(isPasteChord(key("v", { metaKey: true }))).toBe(true)
  expect(isPasteChord(key("v", { ctrlKey: true }))).toBe(false)
})

test("zoom chords step the font size and never reach the guest", () => {
  expect(zoomChord(key("=", { ctrlKey: true }))).toBe(1)
  expect(zoomChord(key("+", { ctrlKey: true, shiftKey: true }))).toBe(1)
  expect(zoomChord(key("-", { ctrlKey: true }))).toBe(-1)
  expect(zoomChord(key("0", { metaKey: true }))).toBe(0)
  expect(zoomChord(key("=", {}))).toBe(undefined)
  expect(zoomChord(key("-", { ctrlKey: true, altKey: true }))).toBe(undefined)
  // Ctrl+_ stays ^_ for the guest.
  expect(zoomChord(key("_", { ctrlKey: true, shiftKey: true }))).toBe(undefined)
  // Nothing the guest could have read: none of them has a control code.
  for (let k of ["=", "+", "-", "0", ")"])
    expect(keyBytes(key(k, { ctrlKey: true }), false)).toBe(undefined)
})
