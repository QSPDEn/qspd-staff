// Noto Sans Thai is bundled with the app (no Google Fonts request), so it also works offline in the PWA.
// Only the weights the UI uses: 400 text, 500 buttons/menu, 600 headings, table headers and <b>.
// Each weight ships thai / latin / latin-ext files; the browser downloads only the ranges a page needs.
import '@fontsource/noto-sans-thai/400.css'
import '@fontsource/noto-sans-thai/500.css'
import '@fontsource/noto-sans-thai/600.css'
