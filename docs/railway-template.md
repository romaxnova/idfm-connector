# Publishing the Railway template (maintainer notes)

The template is the "Deploy on Railway" button: a friend taps it, types a password and their PRIM key, taps
Deploy, and Railway attaches the storage and gives the server its address. It deploys the public image
`ghcr.io/romaxnova/idfm-connector:stable`, so their servers follow your releases: run the **Promote to stable**
workflow (Actions tab) once a version has been checked on your own server, and theirs pick it up at their
next redeploy. Templates can only be created in the Railway dashboard (or with the Railway CLI).

1. Railway → your workspace → **Templates** → **New Template**.
2. **Add** → **Docker Image** → `ghcr.io/romaxnova/idfm-connector:stable` (published by the Image workflow,
   promoted by Promote to stable). Name the service `idfm`.
3. **Variables** of the service (the description is what the person reads on the deploy form):

   | Variable | Value | Description |
   |---|---|---|
   | `ADMIN_PASSWORD` | *(empty: the person fills it in)* | Choose a password (12+ characters). You type it once, when you connect Claude. |
   | `PRIM_API_KEY` | *(empty: the person fills it in)* | Your free token from prim.iledefrance-mobilites.fr (your account → API tokens / Mes jetons d'API). |
   | `HOME_STOP` | *(empty, optional)* | Your usual station, e.g. Fontenay-aux-Roses. Used when you ask without naming one. |
   | `HOME_LINE` | *(empty, optional)* | Your usual line, e.g. RER B. |
   | `PORT` | `8080` | Leave as it is. |

   No `BASE_URL` or `DATA_DIR`: the server reads `RAILWAY_PUBLIC_DOMAIN` and `RAILWAY_VOLUME_MOUNT_PATH`.
   No encryption key: this server stores nothing secret.
4. **Settings** of the service: public networking (HTTP) on port `8080`; healthcheck path `/healthz`;
   restart policy *On failure*; 1 replica.
5. Right-click the service → **Attach volume** → mount path `/data` (keeps Claude connected across deploys
   and the stops list across restarts).
6. **Create Template**, then copy its link (`https://railway.com/deploy/…`).
7. Put the button at the top of the README and in "Start your server":

   ```markdown
   [![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/TEMPLATE-CODE)
   ```

8. Optional: **Publish** it to Railway's marketplace (needs a category, description and readme); open-source
   templates can earn a share of what their deployments spend.

Shortcut for steps 2 to 5: with the new, empty template open in the dashboard, ask Railway's built-in assistant
to fill it in from this list, then check each line before creating the template.

Before sharing the link, deploy it once yourself (a throwaway project), check that `/admin` asks for the
password you typed and shows "key set", that the logs show `listening` and `referential loaded`, then delete
that project.

## Your own server

Your own service (project `idfm-connector`) builds from the repository's `main` branch, like the Telegram
and WhatsApp connectors: every push to `main` redeploys it. Check a new version there before promoting it
to `:stable` for the template.
