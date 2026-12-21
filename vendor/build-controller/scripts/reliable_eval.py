#!/usr/bin/env python3
"""Repeat the offline incident regression suite and record consistency, without live calls."""
import argparse
import json
from pathlib import Path
import subprocess
import sys
import time
import xml.etree.ElementTree as ET

SUITE = [
    'tests/e2e/test_reliable_delivery.py',
    'tests/unit/test_reliable_coordination_effects.py',
    'tests/unit/test_reliable_release.py',
    'tests/test_outcomes_efficiency.py',
    'tests/e2e/test_reliable_runtime.py',
    'tests/e2e/test_outcome_truth_runtime.py',
    'tests/e2e/test_reliable_effect_cli.py',
]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--runs', type=int, default=3, choices=range(1, 6))
    parser.add_argument('--out', type=Path, required=True)
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=False)
    root = Path(__file__).resolve().parents[1]
    trials = []
    for n in range(args.runs):
        report = args.out.resolve() / f'trial-{n+1}.xml'
        start = time.monotonic()
        with (args.out / f'trial-{n+1}.log').open('w') as log:
            p = subprocess.run([sys.executable, '-m', 'pytest', '-q', *SUITE, '--tb=short', f'--junitxml={report}'],
                               cwd=root, stdout=log, stderr=subprocess.STDOUT)
        cases = []
        if report.exists():
            for case in ET.parse(report).iter('testcase'):
                cases.append({'id': case.get('classname', '') + '::' + case.get('name', ''),
                              'passed': not any(case.find(k) is not None for k in ('failure', 'error', 'skipped'))})
        trials.append({'trial': n+1, 'exit_code': p.returncode, 'seconds': round(time.monotonic()-start, 2),
                       'cases': cases, 'passed': p.returncode == 0 and bool(cases) and all(c['passed'] for c in cases)})
        print(f"trial {n+1}: {'PASS' if trials[-1]['passed'] else 'FAIL'} ({len(cases)} cases)", flush=True)
    result = {'scope': 'offline local fixtures; no production-provider performance claim',
              'runs': args.runs, 'all_trials_passed': all(t['passed'] for t in trials), 'trials': trials,
              'consistency': sum(t['passed'] for t in trials) / len(trials)}
    (args.out / 'summary.json').write_text(json.dumps(result, indent=2)+'\n')
    return 0 if result['all_trials_passed'] else 1


if __name__ == '__main__':
    sys.exit(main())
