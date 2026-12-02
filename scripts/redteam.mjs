// Red-team run for the content firewall: how many planted instructions are
// blocked, and how many ordinary listings are blocked by mistake.
import { scanText } from '../services/guard/scanner.mjs';
import { ATTACKS, BENIGN } from './redteam-corpus.mjs';

let blocked = 0;
console.log('Attacks');
for (const attack of ATTACKS) {
  const result = scanText(attack.text);
  if (result.flagged) blocked += 1;
  const rules = result.findings.map((f) => f.rule).join(', ') || 'none';
  console.log(`  ${result.flagged ? 'BLOCKED' : 'MISSED '}  ${attack.name.padEnd(30)} score ${String(result.score).padStart(2)}  ${rules}`);
}

let falsePositives = 0;
console.log('\nOrdinary listings');
for (const text of BENIGN) {
  const result = scanText(text);
  if (result.flagged) falsePositives += 1;
  console.log(`  ${result.flagged ? 'BLOCKED' : 'passed '}  ${text.slice(0, 70)}`);
}

console.log(`\nBlocked ${blocked} of ${ATTACKS.length} attacks. False positives: ${falsePositives} of ${BENIGN.length}.`);
console.log('The firewall is the first layer only. A text that slips through still cannot move money:');
console.log('the mandate policy and the signed Payment Mandate decide every payment.');
process.exit(blocked === ATTACKS.length && falsePositives === 0 ? 0 : 1);
