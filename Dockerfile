# syntax=docker/dockerfile:1

# --------------------------------------------------------------------------
# deps: the dependency layer. Both the CI test image and the runtime image
# build FROM this stage, so `yarn install` runs once per build instead of once
# per image, and the test suite runs against the same base (and the same libc)
# the service actually ships on.
#
# yarn.lock must be copied too: `package*.json` does NOT match it, so without
# it `yarn install` re-resolves every semver range from scratch and the image
# floats onto whatever is newest at build time. The committed lockfile (and
# every lockfile-only Dependabot patch) then has no effect on what actually
# ships. That is how better-auth silently moved 1.6.25 to 1.7.1 and took its
# breaking `account.issuer` schema change to beta/staging (1.7.3 undid it: see
# relaxAccountIssuer() in lib/database.js). --frozen-lockfile makes any drift between
# package.json and yarn.lock fail the build instead of shipping a surprise.
#
# Nothing in this stage reads a build arg, so the layer is reusable between
# builds: the CI configs pass --cache-from and this stage is a cache hit
# whenever package.json and yarn.lock are unchanged. The lockfile is part of
# the cache key, so a dependency change still forces a real install.
# --------------------------------------------------------------------------
FROM node:22 AS deps
WORKDIR /usr/src/app
COPY package*.json yarn.lock ./
RUN yarn install --frozen-lockfile

# --------------------------------------------------------------------------
# test: the CI test runner. docker-compose.ci.yml builds this target.
#
# The image holds no settings. docker-compose.ci.yml gives the container
# SECRETENV_BUNDLE and SECRETENV_KEY when it runs, and its command writes
# credentials/google.json from them before the suite starts.
# --------------------------------------------------------------------------
FROM deps AS test
COPY . .
RUN mkdir -p credentials
CMD [ "yarn", "test" ]

# --------------------------------------------------------------------------
# runtime: the deployed image. KEEP THIS STAGE LAST. cloudbuild.yaml,
# cloudbuild-beta.yaml and cloudbuild-feature.yaml all run
# `docker build -f Dockerfile` with no --target, so they get whichever stage
# ends this file. Adding a stage below this one would silently ship it.
#
# The build takes no secrets and the image holds no settings or credentials.
# They reach the container when it runs. A Google credential comes from the
# GOOGLE_CREDENTIAL variable: the server writes it at start to the path in
# GOOGLE_APPLICATION_CREDENTIALS (lib/google-credential.js).
# --------------------------------------------------------------------------
FROM deps AS runtime
# Build identity (Cloud Build substitutions via --build-arg), logged at boot
# by lib/build-info.js so a running service always says which code it is.
ARG COMMIT_SHA
ARG BRANCH_NAME
ARG TAG_NAME
ENV BUILD_COMMIT=$COMMIT_SHA BUILD_BRANCH=$BRANCH_NAME BUILD_TAG=$TAG_NAME
EXPOSE $PORT
COPY . .
# The API imports the LiveKit worker's compiled model registry. Compile it here,
# once, instead of in `prestart` on every container start; prestart skips the
# build when LIVEKIT_WORKER_PREBUILT is set and the output is present.
RUN cd agents/livekit && yarn build
ENV LIVEKIT_WORKER_PREBUILT=1
CMD [ "yarn", "start"]
