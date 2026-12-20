try {
  const scheme = localStorage.getItem('color-scheme')
  if (scheme === 'light' || scheme === 'dark') {
    document.querySelector('meta[name="color-scheme"]').setAttribute('content', scheme)
    document.documentElement.dataset['theme'] = scheme
  }
  const accent = localStorage.getItem('unicourse-accent')
  if (accent === 'life' || accent === 'regolith' || accent === 'afterglow' || accent === 'unripe') {
    document.documentElement.dataset['accent'] = accent
  }
} catch {}
