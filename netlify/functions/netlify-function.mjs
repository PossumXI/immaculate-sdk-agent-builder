// Netlify Function entry point wrapper so Netlify bundles only this handler
// (keeping server/mcp-http.test.mjs, mcp-http-core.mjs, and standalone.mjs out
// of Netlify's function discovery, which rejects dotted names like *.test).
export { default, config } from '../../server/netlify-function.mjs';
