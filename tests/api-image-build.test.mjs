import fs from 'node:fs';
import yaml from 'js-yaml';

// Settings and credentials reach a container when it runs.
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

describe('Jambonz worker image build', () => {
  const stages = fs.readFileSync('agents/jambonz/Dockerfile', 'utf8').split(/^FROM /m).slice(1);
  const stage = (name) => stages.find((text) => text.split('\n')[0].endsWith(` AS ${name}`));

  test('only the test stage mounts build secrets', () => {
    expect(stages.filter((text) => /type=secret/.test(text))).toEqual([stage('test')]);
  });

  test('the image is built from the build stage, and takes only the marker of a passed test run', () => {
    expect(stages.at(-1)).toBe(stage('runtime'));
    expect(stage('runtime')).toMatch(/^build AS runtime/);
    expect(stage('runtime').match(/^COPY .*$/gm)).toEqual(['COPY --from=test /tests-passed /tests-passed']);
  });
});
