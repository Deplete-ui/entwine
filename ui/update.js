// The "new version" banner, from GET /api/update (desktop app only; elsewhere the status is "off").
// Everything shown is escaped; the download link is https only and opens in the user's browser.

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const httpsOnly = (u) => { try { return new URL(u).protocol === 'https:' ? u : null; } catch { return null; } };
const banner = (text, action = '') => `<div class="setup-banner" role="status"><span>${text}</span>${action}</div>`;

export function updateBannerHtml(u) {
  const v = esc(u?.version);
  switch (u?.status) {
    case 'ready': return banner(`entwine ${v} is ready.`, '<button type="button" data-update-restart="1">Restart to update</button>');
    case 'waiting': return banner(`entwine ${v} will install when the agents finish.`);
    case 'manual': {
      const url = httpsOnly(u.url);
      return url ? banner(`New version ${v} is out.`, `<a class="linkish" href="${esc(url)}" target="_blank" rel="noopener noreferrer">Download</a>`) : '';
    }
    default: return '';
  }
}
