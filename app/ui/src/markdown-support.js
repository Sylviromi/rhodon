// The app's markdown dialect: CommonMark plus GFM tables, strikethrough and
// autolinks.
import { markdown } from '@codemirror/lang-markdown';
import { GFM } from '@lezer/markdown';

export const markdownSupport = markdown({ extensions: GFM });
