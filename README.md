# Gridfinity Studio

Interactive parametric Gridfinity tray designer, custom polyomino drawer planner, print-bed auto-packer, and instant binary STL generator.

Live site: [gridfinity.saahiressa.com](https://gridfinity.saahiressa.com)

## Features
- **Single & Multi-Bin Modes:** Design individual bins or plan a full physical drawer (in mm or inches) with click-and-drag custom shapes (rectangles, L, T, U, Z, +).
- **Organic Ergonomics:** Wall-to-wall or tapered curved floor scoops, bullnose label shelves, and smooth C² quintic side notches.
- **Drawer Autofill & Optimization:** Automatically fill or pack trays into your drawer grid with one-click undo.
- **Instant Export:** Export single STLs, zipped tray sets, or auto-packed 3D printer bed plates.

## Local Development
```bash
npm install
npm run dev
```

## Testing & Building
```bash
npm test
npm run build
```

## Cloudflare Pages Settings
- **Framework preset:** Vite
- **Build command:** `npm run build`
- **Build output directory:** `dist`
- **Custom domain:** `gridfinity.saahiressa.com`
