import { useMediaQuery } from 'ui-kit';

/** Whether the board is phone-wide. The 700 px is backlog-manager's, and the stylesheets' `@media (max-width: 700px)` blocks repeat it: change them together. */
export const useNarrow = (): boolean => useMediaQuery('(max-width: 700px)');
