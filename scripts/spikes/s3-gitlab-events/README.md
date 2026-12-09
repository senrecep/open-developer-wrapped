# S3: GitLab events

Plan §11 S3. Her hedef için: `GET /users?username=`, sonra `/users/:id/events?per_page=100&page=N` iki kez (token'sız, `read_user` token'lı), ardından sonun bir sayfa ötesine boş-sayfa probe'u.

```sh
ODW_SPIKE_GITLAB_TOKEN=... node scripts/spikes/s3-gitlab-events/run.mjs octocat --max-pages 5
```

- Token: `read_user` scope'lu PAT (OAuth app token'ı varsa onunla da koş; `tokenKind` prefix'i raporlar).
- `ODW_SPIKE_GITLAB_URL` yalnızca self-managed denemesi için; varsayılan gitlab.com.
- Bakılacaklar: `x-next-page` boşken biten sayfa, past-end probe'unun status/items değeri, token'sız ve token'lı farkı, `targetTypes.MergeRequest` ve `actionNames`.
- PKCE ve OAuth token prefix'i script'le ölçülmez; OAuth app akışında elle bakılır (runbook).
