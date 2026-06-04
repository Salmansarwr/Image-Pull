# ImagePull Pro

**Scrape → Detect → Download**

Paste a product page URL, scrape all images, detect text with browser-side OCR, and download with smart transformations — no API keys required.

---

## Prerequisites

- **Node.js 18+** ([download](https://nodejs.org/))
- A modern browser (Chrome, Firefox, Edge)

## Quick Start

```bash
# 1. Install backend dependencies
npm install

# 2. Start the proxy server
node server.js

# 3. Open in browser
#    Navigate to http://localhost:3000
```

The server serves `index.html` automatically — no separate file server needed.

## How It Works

1. **Paste** any product page URL and click **Pull Images**
2. The backend scrapes the page HTML and extracts all product image URLs
3. Each image is loaded through the proxy (to avoid CORS issues)
4. **Tesseract.js** runs OCR on each image directly in your browser
5. Based on OCR results:
   - **Text detected** → image downloads as-is
   - **No text detected** → image is flipped horizontally, then downloaded
6. Download individually or bulk-download as a ZIP

## Architecture

```
Browser (index.html)                  Server (server.js:3000)
┌────────────────────┐                ┌─────────────────────┐
│  Paste URL         │──POST /scrape──│  axios + cheerio    │
│                    │◄─ image URLs ──│  HTML parsing        │
│                    │                │                     │
│  Load images       │──GET /proxy ───│  axios arraybuffer  │
│                    │◄─ raw bytes ──│  Content-Type pass  │
│                    │                └─────────────────────┘
│  Tesseract.js OCR  │  (in-browser, Web Workers)
│  Canvas flip       │  (if no text detected)
│  JSZip + FileSaver │  (bulk download)
└────────────────────┘
```

## Notes

- **First run**: Tesseract.js downloads its English language model (~10 MB). Subsequent runs use the cached version and are instant.
- **Blocked sites**: Some sites (e.g. Amazon) aggressively block scraping. Works best with:
  - Shopify stores
  - WooCommerce sites
  - AliExpress
  - Daraz
  - Most independent e-commerce sites
- **OCR threshold**: An image is classified as "contains text" when Tesseract returns `confidence > 30` AND detected text has more than 3 characters. Adjust in `index.html` if needed.

## File Structure

```
imagepull-pro/
├── index.html       ← Full frontend (HTML + CSS + JS in one file)
├── server.js        ← Node.js Express backend (scrape + proxy)
├── package.json     ← Backend dependencies
└── README.md        ← This file
```

## License

MIT
