CREATE TABLE IF NOT EXISTS public.omp_archive_attempts (
 path text PRIMARY KEY,
 attempted_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS public.omp_archive_entries (
 path text NOT NULL,
 seq bigint NOT NULL,
 part integer NOT NULL,
 kind text NOT NULL,
 role text,
 at_ms bigint,
 text text,
 session_id text,
 cwd text,
 parent text,
 PRIMARY KEY(path,seq,part)
);
CREATE INDEX IF NOT EXISTS omp_archive_entries_role_time ON public.omp_archive_entries(role,at_ms);
CREATE TABLE IF NOT EXISTS public.omp_archive_coverage (
 path text PRIMARY KEY,
 byte_len bigint NOT NULL,
 mtime_ms bigint NOT NULL
);
CREATE OR REPLACE FUNCTION public.omp_archive_project(p_path text,p_seq bigint,p_content text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE raw text; body jsonb; message jsonb; content jsonb; message_text text; part_number integer:=0; message_role text; probe text;
BEGIN
 DELETE FROM public.omp_archive_entries WHERE path=p_path AND seq=p_seq;
 FOR raw IN SELECT value FROM regexp_split_to_table(p_content,E'\n') AS value LOOP
  part_number:=part_number+1;
  probe:=substring(raw,1,1024);
  IF probe !~ '^\{[[:space:]]*"type"[[:space:]]*:[[:space:]]*"(message|session)"' THEN CONTINUE; END IF;
  IF probe ~ '^\{[[:space:]]*"type"[[:space:]]*:[[:space:]]*"message"' AND probe !~ '"role"[[:space:]]*:[[:space:]]*"(user|assistant)"' THEN
   INSERT INTO public.omp_archive_entries(path,seq,part,kind) VALUES(p_path,p_seq,part_number,'message');
   CONTINUE;
  END IF;
  BEGIN body:=raw::jsonb; EXCEPTION WHEN invalid_text_representation THEN CONTINUE; END;
  message:=body->'message'; message_role:=message->>'role'; content:=message->'content'; message_text:=NULL;
  IF message_role IN ('user','assistant') THEN
   IF jsonb_typeof(content)='string' THEN message_text:=message->>'content';
   ELSIF jsonb_typeof(content)='array' THEN
    SELECT string_agg(block->>'text','' ORDER BY ordinal) INTO message_text FROM jsonb_array_elements(content) WITH ORDINALITY AS blocks(block,ordinal) WHERE block->>'type'='text';
   END IF;
  END IF;
  INSERT INTO public.omp_archive_entries(path,seq,part,kind,role,at_ms,text,session_id,cwd,parent)
  VALUES(p_path,p_seq,part_number,body->>'type',message_role,
   CASE WHEN body->>'timestamp' IS NOT NULL THEN (extract(epoch FROM (body->>'timestamp')::timestamptz)*1000)::bigint END,
   message_text,body->>'id',body->>'cwd',body->>'parentSession');
 END LOOP;
END $$;
CREATE OR REPLACE FUNCTION public.omp_archive_entry_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN DELETE FROM public.omp_archive_entries WHERE path=OLD.path AND seq=OLD.seq; RETURN OLD; END IF;
 IF TG_OP='UPDATE' AND (OLD.path<>NEW.path OR OLD.seq<>NEW.seq) THEN DELETE FROM public.omp_archive_entries WHERE path=OLD.path AND seq=OLD.seq; END IF;
 PERFORM public.omp_archive_project(NEW.path,NEW.seq,NEW.line);
 RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION public.omp_archive_file_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN
  DELETE FROM public.omp_archive_entries WHERE path=OLD.path;
  DELETE FROM public.omp_archive_coverage WHERE path=OLD.path;
  RETURN OLD;
 END IF;
 IF TG_OP='UPDATE' AND OLD.path<>NEW.path THEN
  DELETE FROM public.omp_archive_entries WHERE path=OLD.path;
  DELETE FROM public.omp_archive_coverage WHERE path=OLD.path;
 END IF;
 IF TG_OP='INSERT' OR OLD.content IS DISTINCT FROM NEW.content THEN PERFORM public.omp_archive_project(NEW.path,0,NEW.content); END IF;
 -- Existing incomplete paths stay incomplete until their bounded backfill finishes.
 IF TG_OP='INSERT' THEN INSERT INTO public.omp_archive_coverage(path,byte_len,mtime_ms) VALUES(NEW.path,NEW.byte_len,NEW.mtime_ms) ON CONFLICT(path) DO NOTHING; END IF;
 UPDATE public.omp_archive_coverage SET byte_len=NEW.byte_len,mtime_ms=NEW.mtime_ms WHERE path=NEW.path;
 RETURN NEW;
END $$;
DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='omp_archive_entry_changed') THEN
 CREATE TRIGGER omp_archive_entry_changed AFTER INSERT OR UPDATE OR DELETE ON public.omp_session_files_entries FOR EACH ROW EXECUTE FUNCTION public.omp_archive_entry_changed();
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='omp_archive_file_changed') THEN
 CREATE TRIGGER omp_archive_file_changed AFTER INSERT OR UPDATE OR DELETE ON public.omp_session_files FOR EACH ROW EXECUTE FUNCTION public.omp_archive_file_changed();
 END IF;
END $$;
