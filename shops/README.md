# Add a shop with one file

A Georgian shop joins Mindoba with one catalog file. No code, no acquirer change.

1. Copy `example-shop.json.example` to `shops/<id>.json`. The file name is the shop id: lower-case Latin letters, digits and hyphens, 3 to 32 characters (`batumi-tech.json`).
2. Fill in the shop and its products. Categories must be ones mandates can name: `audio`, `peripherals`, `monitors`, `accessories`, `home`, `groceries`.
3. Check it: `npm run shop:check -- shops/<id>.json`. The check validates every field and runs the Guard's content firewall over every title and description, so a listing that would be quarantined is caught before it goes live.
4. Restart the services (`npm start`). The shop gets its own MCP server behind the Guard, its own signing key, a sandbox bank client and a port after the built-in shops (4104, 4105, ...). It appears in the console, the drafter offers it, and the agent can search and buy from it under any mandate that allows it.

The card rail works at once. For the Solana rail, run `npm run solana:setup` once so the new shop's wallet exists on Devnet.

What the file does not change: the shop never sees the user's card or keys, the agent reaches it only through the Guard, and the Guard decides every payment.
