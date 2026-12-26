import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDataset } from './dataset.js';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const { report } = await parseDataset();
const reportPath = resolve(projectRoot, 'data/validation-report.json');
await mkdir(dirname(reportPath), { recursive: true });
await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
if (!report.passed) process.exitCode = 1;
