# safari-sheet-probe

Opens a few pages in real iOS Safari (iPhone simulator on a GitHub macOS runner), opens the date picker in the embedded booking frame and records whether its Apply button is on screen and tappable, for each Safari tab layout.

Evidence (screenshots, videos, accessibility trees, measurements and `index.html`) is uploaded as the `evidence` artifact of each run.

The probe only opens pages and the date picker. It never searches or books.
