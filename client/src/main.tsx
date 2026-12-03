import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

// The one face the board is set in, self-hosted so the page renders with no third-party fetch. Four weights, none lighter than 400 or heavier than 700.
import '@fontsource/hanken-grotesk/400.css';
import '@fontsource/hanken-grotesk/500.css';
import '@fontsource/hanken-grotesk/600.css';
import '@fontsource/hanken-grotesk/700.css';

// ui-kit's one stylesheet (the version chip), imported here and never from a component, so a Jest suite over its CommonJS build never meets a `.css`
// import. Before ours: `styles.css` maps its `--uk-*` tokens and places the chip with `.rail-foot`, which wins on order.
import 'ui-kit/styles.css';
import './styles.css';
// The shared view components' look (components/), imported once here rather than from each component.
import './components/components.css';
import { App } from './App';

const root = document.getElementById('root');
if (!root) throw new Error('#root is missing from index.html');
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>
);
