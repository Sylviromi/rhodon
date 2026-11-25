// Clipboard copy that tries to remove itself, so invite keys do not linger.
export const EPHEMERAL_CLIPBOARD_MS = 30000;

export async function copyEphemeral(text, {
  clipboard = globalThis.navigator?.clipboard,
  delayMs = EPHEMERAL_CLIPBOARD_MS,
  setTimer = setTimeout,
} = {}) {
  if (!clipboard || typeof clipboard.writeText !== 'function') {
    throw new Error('Clipboard is not available');
  }

  await clipboard.writeText(text);

  setTimer(async () => {
    try {
      if (typeof clipboard.readText !== 'function') return;
      const current = await clipboard.readText();
      if (current === text) await clipboard.writeText('');
    } catch {
      // Reading/clearing can fail without a user gesture; best effort only.
    }
  }, delayMs);

}
