# UniCourse

Local preview and review workbench for university STEM courses. Indexes textbooks, lecture slides, handwritten notes, homework, exams, answer keys, and lecture recordings into a unified workspace centered on **annotated two-column Cornell handouts**, connected to study plans, multimodal Q&A with on-demand source evidence, and numerically verified practice problems.

## Usage

Run in an environment with `Node.js`, `pnpm`, `poppler` (`pdfinfo` / `pdftoppm`), `ffmpeg` (`ffmpeg` / `ffprobe`), and `typst` (all provided by [`devenv.nix`](./devenv.nix)), along with a local `magpie` gateway:

```bash
pnpm install
pnpm build
pnpm start
```

Open `http://127.0.0.1:3847` after startup to enter the course home. Click a course to open the Cornell handout workbench, or jump directly to specific handout modules, study plans, Q&A history, and practice problems from the sidebar outline or URL path.

Development and test commands:

```bash
pnpm dev        # Start the backend server (127.0.0.1:3847)
pnpm dev:web    # Start the Vite frontend dev server
pnpm test       # Run unit and component tests
```

Environment variables: `UNICOURSE_DATA_DIR` (defaults to `data/` at the repository root), `UNICOURSE_HOST` (defaults to `127.0.0.1`), `UNICOURSE_PORT` (defaults to `3847`), `MAGPIE_BASE_URL` (defaults to `http://127.0.0.1:3425/v1`), and `MAGPIE_API_KEY`.

## Highlights

- **Annotated two-column Cornell handouts**: Synthesizes slides, lecture recordings, worked homework examples, and weak spots across a selected chapter or full course into `CUES / NOTES` preview and review handouts with wavy underlines, double underlines, emphasis dots, red circles, yellow highlights, margin callouts, key formula boxes, and pitfall boxes, plus one-click active-recall masking, `cornell.typ` Typst source export, and direct PDF compilation.
- **PageIndex backbone with on-demand source evidence**: Uses the chapter tree as a knowledge index and filter hub for handouts, study plans, and practice without cluttering the viewport with raw scans; clicking a citation badge opens the evidence drawer on demand to highlight the exact bounding box or seek muted to the audio/video timestamp.
- **Grounded answers and numerical verification**: Enforces strict separation between source evidence, final answers, and derivations with validated citation coordinates, and runs AI-generated targeted practice problems through an isolated JS math sandbox before storing or displaying them.

See [UniCourse vs. Gemini Notebook](./docs/vs-gemini-notebook.md) for a detailed comparison of strengths and trade-offs against Gemini Notebook (formerly NotebookLM).

## Credits

- [Incipit](https://github.com/caelyreth/incipit): Super thx for its extraordinary UI and animations! Most of this UI is borrowed from it.
- [Gemini Notebook (aka NotebookLM)](https://notebooklm.google/): idea inspiration

## License

AGPL-3.0
