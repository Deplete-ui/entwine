// The window's native parts as plain data and small functions, so they can be tested without Electron.

const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]']);

/** The address to hand to the user's browser: https, or http on this machine (a dev server an agent started). Anything else is null. */
function webLink(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || (u.protocol === 'http:' && LOCAL.has(u.hostname)) ? u.href : null;
  } catch { return null; }
}

/** The app menu. Off a Mac it stays hidden (Alt shows it): it is there for the editing and zoom keys. */
function appMenu(platform) {
  if (platform === 'darwin') return [{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' }];
  return [
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomIn', accelerator: 'CommandOrControl+=', visible: false }, // the + key without Shift
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
  ];
}

/** What a right-click offers: spelling and editing in a field, Copy on selected text, nothing elsewhere. */
function contextMenu({ isEditable, selectionText = '', editFlags = {}, misspelledWord = '', dictionarySuggestions = [], linkURL = '' }, { replace, learn, copyLink }) {
  const link = webLink(linkURL) ? [{ label: 'Copy link', click: () => copyLink(linkURL) }] : [];
  if (!isEditable) return [...(selectionText.trim() ? [{ role: 'copy' }] : []), ...link];
  const spelling = misspelledWord
    ? [...dictionarySuggestions.map((word) => ({ label: word, click: () => replace(word) })), { label: 'Add to dictionary', click: () => learn(misspelledWord) }, { type: 'separator' }]
    : [];
  return [
    ...spelling,
    { role: 'cut', enabled: Boolean(editFlags.canCut) },
    { role: 'copy', enabled: Boolean(editFlags.canCopy) },
    { role: 'paste', enabled: Boolean(editFlags.canPaste) },
    { type: 'separator' },
    { role: 'selectAll' },
  ];
}

module.exports = { appMenu, contextMenu, webLink };
