import http from 'k6/http';
import { check, sleep } from 'k6';
import { SharedArray } from 'k6/data';
import { Rate } from 'k6/metrics';
import exec from 'k6/execution';

const origin = __ENV.LOOKUP_QA_ORIGIN || 'http://127.0.0.1:18106';
if (origin !== 'http://127.0.0.1:18106') throw new Error('Run only against the isolated lookup QA server');

const fixtures = new SharedArray('synthetic checker inputs', () => JSON.parse(open(__ENV.LOOKUP_QA_FIXTURES)));
const validLookups = new Rate('valid_lookups');

export const options = {
  vus: 20,
  duration: '45s',
  thresholds: {
    http_req_duration: ['p(95)<=1000'],
    valid_lookups: ['rate>=0.99'],
  },
};

export default function () {
  const input = fixtures[exec.scenario.iterationInTest % fixtures.length];
  const response = http.post(origin + '/api/v1/checks/' + input.path, JSON.stringify(input.body), {
    headers: { 'Content-Type': 'application/json' },
    tags: { name: 'checker-' + input.path },
  });
  validLookups.add(check(response, {
    'expected lookup response': result => result.status === 200 && result.json('status') === input.expected,
  }));
  sleep(0.25);
}
