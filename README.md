# Matter connector for Claude

A remote MCP server that connects Claude to [Matter](https://getmatter.com), using Matter's [public API](https://docs.getmatter.com/api). It runs on Cloudflare Workers. Not an official Matter product.

Requires Matter Pro (for the API token) and a Cloudflare account.

## Set up

1. Deploy. The first deploy also creates the KV namespace that holds sign-ins.

   ```sh
   npm install
   npx wrangler login
   npm run deploy
   ```

2. In Claude, open Settings → Connectors → Add custom connector and enter `https://<your-worker>.workers.dev/mcp`.
3. Click Connect, then paste an API token from [Matter settings](https://web.getmatter.com/settings). Untick the checkbox for read-only access.

For Claude Code: `claude mcp add --transport http matter https://<your-worker>.workers.dev/mcp`, then `/mcp` to sign in.

## Tools

| Read | Write |
| --- | --- |
| `list_items` (inbox, queue, archive) | `save_item` |
| `search_items` | `update_item` (move, favorite, progress) |
| `read_item` (full text) | `add_tag`, `remove_tag` |
| `list_highlights` | `set_highlight_note` |
| `list_tags`, `list_reading_sessions` | |

Matter's API can't list, add or remove RSS subscriptions; posts from them appear in the inbox. Deleting items, tags and highlights is possible in the API but left out here because it is permanent.

## Security

- Each person signs in with their own Matter token. It is stored in KV encrypted with a key that only the client's OAuth token can unlock.
- Anyone who knows the URL can connect their own Matter account, but not reach yours.
- To cut off access, revoke the token in Matter.

## Develop

`npm run check` type-checks. `npm test` runs the Worker locally against a mock Matter API.

## License

[MIT](LICENSE)
