/** Physical key and Windows virtual key code of each printable ASCII character
 * on a US keyboard, as Playwright's own `keyboard.type()` sends them. */
const unshifted: Record<string, [code: string, keyCode: number]> = {
  ' ': ['Space', 32], '-': ['Minus', 189], '=': ['Equal', 187], '[': ['BracketLeft', 219], ']': ['BracketRight', 221],
  '\\': ['Backslash', 220], ';': ['Semicolon', 186], "'": ['Quote', 222], ',': ['Comma', 188], '.': ['Period', 190],
  '/': ['Slash', 191], '`': ['Backquote', 192],
};
/** A shifted character comes from the key of its unshifted partner. */
const shifted: Record<string, string> = {
  '!': '1', '@': '2', '#': '3', '$': '4', '%': '5', '^': '6', '&': '7', '*': '8', '(': '9', ')': '0',
  _: '-', '+': '=', '{': '[', '}': ']', '|': '\\', ':': ';', '"': "'", '<': ',', '>': '.', '?': '/', '~': '`',
};

function keyOf(char: string): [code: string, keyCode: number] | undefined {
  if (/^[a-z]$/i.test(char)) return [`Key${char.toUpperCase()}`, char.toUpperCase().charCodeAt(0)];
  if (/^[0-9]$/.test(char)) return [`Digit${char}`, char.charCodeAt(0)];
  return unshifted[char] ?? (shifted[char] !== undefined ? keyOf(shifted[char]) : undefined);
}

/** Fields of `Input.dispatchKeyEvent` for one key going down or up. */
export interface KeyEvent { type: 'keyDown' | 'keyUp'; key: string; code: string; windowsVirtualKeyCode: number; text?: string; unmodifiedText?: string }

/** The `Input.dispatchKeyEvent` pair that types one printable ASCII character
 * as a real key press. Without `code` and `windowsVirtualKeyCode` a page sees
 * `keyCode` 0 and an empty `code`, and boxes that check them, such as one-digit
 * code boxes that take digits only, drop the character. */
export function keyPress(char: string): [down: KeyEvent, up: KeyEvent] | undefined {
  const key = keyOf(char);
  if (!key) return undefined;
  const [code, windowsVirtualKeyCode] = key;
  return [
    { type: 'keyDown', key: char, code, windowsVirtualKeyCode, text: char, unmodifiedText: char },
    { type: 'keyUp', key: char, code, windowsVirtualKeyCode },
  ];
}
