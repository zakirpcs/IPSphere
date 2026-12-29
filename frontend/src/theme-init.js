// Runs before the page is drawn, so a saved light theme never flashes dark
// and a collapsed menu never flashes open.
// A separate file, not inline: the Content-Security-Policy only allows scripts from this server.
try {
  if (localStorage.getItem('ipsphere-theme') === 'light') document.documentElement.dataset.theme = 'light';
  if (localStorage.getItem('ipsphere-sidebar') === 'collapsed') document.documentElement.dataset.sidebar = 'collapsed';
} catch { /* storage blocked: stay dark, menu expanded */ }
