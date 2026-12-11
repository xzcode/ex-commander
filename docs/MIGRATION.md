# Migration and recovery / 迁移与恢复

## Move the controller

1. Record the exact application commit/version and PUBLIC_URL. Enter maintenance mode to prevent new remote operations and close existing attachments. Long-running remote services or tmux tasks may continue.
2. Run `bash scripts/backup.sh` on the old deployment. It stops the controller, obtains the offline lease, exports encrypted BSON-preserving records, and restarts an originally running controller. Maintenance stays enabled. Verify the command succeeded and keep an independent copy.
3. Prepare the new host using the same release and its own MongoDB. Run initialization to create fresh database passwords, but replace the newly generated master key with the original master key before restoring. Securely transfer the old backup passphrase separately. Do not overwrite new database passwords with irrelevant old MongoDB credentials.
4. Transfer the encrypted `.rcmb` file to `backups/`, transfer deployment settings, and set the same stable HTTPS origin. Keep the old controller stopped before the final cutover.
5. Build the image and start only MongoDB on the new host (`docker compose up -d mongo`, `docker compose build server`), then run `bash scripts/restore.sh backups/file.rcmb`. The restore starts the application only after successful import and leaves maintenance enabled.
6. Log in with the administrator account restored from the backup. Browser sessions, authorization codes and OAuth refresh tokens are deliberately invalidated. Existing non-revoked personal access tokens retain their stored expiry and host grants; changing PUBLIC_URL changes the accepted resource audience and requires new tokens.
7. Verify configuration and fingerprint provenance. Leave maintenance mode explicitly, perform limited read-only SSH checks, then switch DNS/proxy routing. Reconnect AI clients. OAuth clients may need a new authorization flow.
8. Keep the old instance off. Reattach durable tasks using their recorded job IDs and original authorized caller. Inspect the remote task before deciding whether it needs to be restarted.

## What is included

Users/password hashes, host definitions, encrypted SSH credentials, token metadata/hashes, OAuth client registrations, jobs, audit and settings. The archive has an authenticated versioned manifest, collection counts and BSON records preserving dates. It is compressed and encrypted using AES-256-GCM with a passphrase-derived key.

The master key, backup passphrase, HTTPS certificate storage, live SSH connections, terminal output buffers, searches, remote application files, game databases, remote Docker volumes, and operating-system users are not included. Losing the original master key prevents decrypting restored SSH credentials.

## Restore safety

Default restore refuses nonempty configured data. `--replace` obtains a fresh safety backup before replacing an existing deployment. All archive authentication and staging validation happen before live collection publication. Publication is atomic per collection, not a transaction across the entire database. A failure during publication must leave the controller stopped; recover from the safety backup before resuming.

Only the application-defined collections are published. Existing empty indexed collections are handled explicitly. No unrelated MongoDB database is dropped by restore. Do not let external writers modify the application database during an offline snapshot or restore.

## Move a controlled host instead

Preserve its stable host ID, update address/port/credential and verify the new host fingerprint independently. Existing terminal attachments close on host changes. Migrate that host's business files and databases using a separate application-specific plan. Updating an SSH address is not a business-data migration.

## Recovery boundary

Ordinary SSH sessions cannot be transparently migrated. Durable tmux tasks live on the controlled host and can be reattached, but do not survive loss of that controlled host unless separately supervised and persisted there. A disconnected job record is not proof that the job finished.
