# Ricezione email da Gmail

La funzione `receive-email` legge `INBOX` di `longibessservice@gmail.com` via IMAP in sola lettura. Usa gli identificativi delle email per associare una risposta alla conversazione del ticket, anche se cambia l’oggetto. Un messaggio senza riferimenti riconosciuti entra nella coda Inbox. Il database scarta i duplicati tramite Message-ID e la funzione riparte dall’ultimo messaggio elaborato. L’importazione comprende il testo e i destinatari visibili. Gli allegati restano nella casella.

## Attivazione

1. Verifica che il collega abbia configurato i Secrets IMAP e SMTP per la casella Gmail. Ha già verificato la parte di invio.
2. In Supabase, esegui `migrations/migration_v47.sql` nel SQL Editor. La ricezione riusa `ingest_ticket_email` della migrazione v25.
3. In **Edge Functions**, crea `receive-email` usando `supabase/functions/receive-email/index.ts`. Disattiva **Verify JWT** per questa funzione, che autentica il cron tramite l’header `X-Inbound-Sync-Secret`.
4. Configura i segreti in **Edge Functions → Secrets**.

| Segreto | Valore |
| --- | --- |
| `IMAP_HOST` | `imap.gmail.com` |
| `IMAP_USER` | `longibessservice@gmail.com` |
| `IMAP_PASS` | Password per app Gmail già inserita dal collega. |
| `IMAP_IMPORT_FROM` | Prima data da importare, nel formato `YYYY-MM-DD`. Usa il giorno del test per recuperare anche una risposta già arrivata. |
| `INBOUND_ACTOR_ID` | UUID di un utente interno attivo. Verrà usato per registrare i messaggi in ingresso. |
| `INBOUND_SYNC_SECRET` | Valore casuale con almeno 32 caratteri, da usare anche per il cron. |

L’UUID si può copiare dall’utente scelto in **Authentication → Users**. Aggiorna anche la funzione esistente `send-email` con `supabase/functions/send-email/index.ts`, così il campo Reply-To coincide con la casella Gmail. Le copie di test inviate da questa casella a se stessa vengono ignorate in ricezione.

## Prova e pianificazione

In **Edge Functions → receive-email → Test**, invia una richiesta **POST** con corpo `{}` e header `X-Inbound-Sync-Secret` impostato al valore configurato. Questa prova importa i messaggi effettivi. Per verificarla, rispondi direttamente da una casella esterna a una nuova email partita da T-0150, avvia il test e controlla la stessa conversazione in Ticket Email. Una nuova email che contiene solo T-0150 nell’oggetto entra invece in Inbox.

Dopo una prova riuscita, crea in **Integrations → Cron** un job HTTP **POST** ogni minuto verso `https://<project-ref>.supabase.co/functions/v1/receive-email`. Usa lo stesso header, preferibilmente salvando il valore in **Vault** e costruendo la richiesta nel job SQL. Esempio del comando del job, con il segreto già salvato in Vault come `inbound_mail_sync`.

```sql
select net.http_post(
  url := 'https://<project-ref>.supabase.co/functions/v1/receive-email',
  headers := jsonb_build_object(
    'Content-Type', 'application/json',
    'X-Inbound-Sync-Secret',
    (select decrypted_secret from vault.decrypted_secrets where name = 'inbound_mail_sync')
  ),
  body := '{}'::jsonb,
  timeout_milliseconds := 55000
);
```

La risposta contiene i conteggi `processed`, `skipped` e `pending`. Un errore restituisce la fase raggiunta. `connect` e `select-inbox` possono indicare un problema di rete, autenticazione o autorizzazione IMAP. Controlla la prova dal progetto Supabase prima di attivare il cron.
