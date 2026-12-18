# Orbit-AI

**OrbitAi** — a self-contained AI assistant web app (dark theme).

**Live site:** https://orbit-ai-jusnies-projects.vercel.app

## Structure

- `index.html` — the website: the complete OrbitAi web app as a single self-contained HTML file (inlined CSS/JS, favicon included). This is what the Vercel deployment serves.
- `IORBIT/` — files from the Android app archive the site was built from. The original web app lives at `IORBIT/assets/www/index.html`; `IORBIT/assets/app_config.json` and `IORBIT/assets/app_icon.png` hold the app config and icon.

## Local preview

```bash
python3 -m http.server 8000
# open http://localhost:8000
```
