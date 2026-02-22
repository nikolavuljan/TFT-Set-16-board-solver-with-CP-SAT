<img width="1283" height="1897" alt="image" src="https://github.com/user-attachments/assets/84cf1cc2-6bb0-453f-8889-ae1f58ff18df" />



# TFT Set 16 Board Recommender

Small web app for generating TFT boards, with two modes:
- `Ryze Board` (origin-focused)
- `Bronze for Life` (overall non-unique trait count)

There are two solver paths in the app:
- normal fast solver (runs in the browser)
- `CP-SAT mode` (calls a backend CP-SAT solver)

---

## Quick start

### 1) Fast local run (no CP-SAT backend)

```bash
npm run serve
```

Open: `http://localhost:5173`

This is the easiest way to run it, but `CP-SAT mode` will not work here.

### 2) Full run with CP-SAT (recommended)

Install Python dependency once:

```bash
npm run cp:deps
```

Start app + API server:

```bash
npm run serve:cp
```

Open: `http://localhost:5173`

---

## Deploy notes

If you want `CP-SAT mode`, deploy with the Node server (`server.mjs`), not static hosting only.

### Requirements
- Node 18+ (Node 22 used during development)
- Python 3.10+
- `ortools` Python package

### Start command

```bash
npm run serve:cp
```

### Port

The server reads `PORT` from env, defaults to `5173`.

Example:

```bash
PORT=8080 npm run serve:cp
```

### One-line deploy checklist

1. Install node deps (if your platform needs it): `npm install`
2. Install solver deps: `npm run cp:deps`
3. Run: `npm run serve:cp`

---

## How the CP-SAT solver works (the short version)

When `CP-SAT mode` is on (Ryze mode), frontend sends a POST to:

`/api/solve/cp-sat`

Payload includes:
- level
- required traits
- required/disabled units
- emblems

The backend does this:

1. **Maximize active origins** with CP-SAT.
2. With that origin count fixed, **maximize active classes**.
3. Enumerate boards in class-count buckets (high to low), preferring non-Galio versions first.
4. Return board unit IDs + metadata.

Frontend converts that into the normal board cards you see.

So in practice it behaves like:
- first priority: max origins
- second priority: max classes
- then show variants

---

## Current limitations

- CP-SAT path currently supports **Ryze mode** only.
- Bronze mode still uses the in-browser solver.
- If backend is down/missing deps, `CP-SAT mode` returns an error instead of freezing the UI.

---

## Useful scripts

- `npm run serve` -> static frontend only
- `npm run serve:debug` -> static frontend with no cache + CORS (debugging)
- `npm run serve:cp` -> Node server + CP-SAT API
- `npm run cp:deps` -> installs Python OR-Tools

---

## Project files

- `public/` -> frontend app
- `public/app.js` -> UI + browser solver + CP-SAT API client
- `server.mjs` -> static file server + `/api/solve/cp-sat`
- `solver_cp_sat.py` -> OR-Tools CP-SAT model + board enumeration
