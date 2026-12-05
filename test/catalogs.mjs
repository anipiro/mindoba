// The shop catalogues, loaded for the tests.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, MERCHANTS } from '../shared/config.mjs';

export default MERCHANTS.map((id) => JSON.parse(fs.readFileSync(path.join(ROOT, 'services/merchant/catalogs', `${id}.json`), 'utf8')));
