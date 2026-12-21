# The staging API server inside the cluster

Staging's API server runs on Cloud Run. It cannot reach a service that has no public address in the staging cluster, such as the presence store (`docs/phone-system.md`, "The presence store"). This is a second copy of it, inside that cluster, for the services that run there. It has no public address.

| | Cloud Run | This copy |
|---|---|---|
| Who uses it | The dashboard, anything outside the cluster | Call control, then the Pipecat workers, then appedge |
| Image | `llm-agent-staging`, moved by each staging build | The same, but **only after a restart** |
| Database | Staging's | The same one. It does no schema work |
| Who is on a call | From the call records | From the presence store |

Both answers come from call control, so they agree but for the moment it takes to write. Only the hunt order of a call that this copy resolves comes from the store.

**Keep them on one build.** They share a database, so an older copy can meet a schema it does not know. After each staging build:

```shell
kubectl --context=<ams3 context> -n llm-agent rollout restart deployment/llm-agent
```

It takes about 25 seconds, and the old copy answers until the new one does. Call control logs one `no answer to the phone resync claim: will ask again`. That is expected: the restart ends a request it keeps open.

## Before the first apply

1. The presence store runs in the cluster (`deploy/k8s/base-presence` in the aplisay-b2bua repo).
2. The namespace, and the pull Secret `aplisay-ar-pull` on its default service account, as for `deploy/k8s/beta`:

   ```shell
   kubectl --context=<ams3 context> apply -f deploy/k8s/staging/namespace.yaml
   ```

3. The settings, from the same `.env.staging` as Cloud Run:

   ```shell
   ./deploy/bundle-secretenv.sh --env=staging --target=k8s
   ```

4. The store's address, with the password of its user `api`. Put the address in a file first, so that it is not in your shell's history:

   ```shell
   kubectl --context=<ams3 context> -n llm-agent create secret generic presence-store --from-file=url=<file>
   ```

   The file holds `redis://api:<password>@presence.b2bua.svc.cluster.local:6379` and no line end.
5. The settings the Cloud Run service has outside the bundle. `NODE_ENV` and `PBX_RELEASE` are in `deployment.yaml`. Compare them first: a copy with another release answers calls differently, and one with another `NODE_ENV` keeps recordings and fallback messages in another place. Cloud Run's `NODE_ENV` is the one in its start command (`yarn stage`), not the one in this list.

   ```shell
   gcloud run services describe llm-agent-staging --region=europe-west1 \
     --format='yaml(spec.template.spec.containers[0].env, spec.template.spec.containers[0].args)'
   ```

6. The database lets the cluster's nodes in, as it does for the provisioning service.

## Putting it to use

Each step can be undone by putting the old address back.

1. Apply it, and check that `GET /api/health` answers from inside the cluster.
2. Call control: `CALLCTL_LLM_AGENT_URL=http://llm-agent.llm-agent.svc.cluster.local/api`, in `do-staging-callctl` of the aplisay-b2bua repo. Do this only once this copy answers: call control refuses calls when it gets no plan.
3. The Pipecat workers: `SERVICE_BASE_URI=http://llm-agent.llm-agent.svc.cluster.local` in their settings. An agent's `extension_status` is answered by the server its worker calls, so until then that tool reads the call records.
4. appedge: `APPEDGE_LLM_AGENT_URL=http://llm-agent.llm-agent.svc.cluster.local/api` and `APPEDGE_LLM_AGENT_ALLOW_HTTP=1`, in `do-staging-appedge` of the aplisay-b2bua repo. This copy must have the same `APPEDGE_SHARED_TOKEN` and `BROWSER_PHONE_TOKEN_SECRET` as Cloud Run. Until then the people list of a phone client does not say whose mobile is on do not disturb.
