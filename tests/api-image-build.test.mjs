import fs from 'node:fs';
import yaml from 'js-yaml';

// Settings and credentials reach the API server's container when it runs.
const DIR = 'deploy/gcp/cloudrun';
const BUILDS = ['cloudbuild.yaml', 'cloudbuild-beta.yaml', 'cloudbuild-staging.yaml', 'cloudbuild-feature.yaml'];

describe('API server image build', () => {
  test('the Dockerfile mounts no build secrets', () => {
    expect(fs.readFileSync('Dockerfile', 'utf8')).not.toMatch(/type=secret/);
  });

  test.each(BUILDS)('%s builds the image with no secrets', (file) => {
    const { steps } = yaml.load(fs.readFileSync(`${DIR}/${file}`, 'utf8'));
    const build = steps.find((step) => step.id === 'Build');
    expect(build.args.join(' ')).toMatch(/-f Dockerfile/);
    expect(build.args.join(' ')).not.toMatch(/--secret/);
    expect(build.secretEnv).toBeUndefined();
  });

  test.each(BUILDS)('%s lists secrets only when a step uses them', (file) => {
    const { steps, availableSecrets } = yaml.load(fs.readFileSync(`${DIR}/${file}`, 'utf8'));
    expect(Boolean(availableSecrets)).toBe(steps.some((step) => step.secretEnv));
  });
});
