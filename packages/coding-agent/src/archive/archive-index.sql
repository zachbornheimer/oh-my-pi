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
ALTER TABLE public.omp_archive_coverage ADD COLUMN IF NOT EXISTS projection_version integer NOT NULL DEFAULT 0;
CREATE OR REPLACE FUNCTION public.omp_archive_projection_version() RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT 2 $$;

CREATE OR REPLACE FUNCTION public.omp_archive_project(p_path text,p_seq bigint,p_content text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE raw_line text; record_value jsonb; message_payload jsonb; message_content jsonb; message_text text; line_number integer:=0; message_role text;
BEGIN
 DELETE FROM public.omp_archive_entries WHERE path=p_path AND seq=p_seq;
 -- part identifies the physical JSONL line, including skipped malformed or unsupported records.
 FOR raw_line IN SELECT value FROM regexp_split_to_table(p_content,E'\n') AS value LOOP
  line_number:=line_number+1;
  BEGIN record_value:=raw_line::jsonb; EXCEPTION WHEN invalid_text_representation THEN CONTINUE; END;
  IF record_value->>'type' NOT IN ('message','session') OR record_value->>'type' IS NULL THEN CONTINUE; END IF;
  message_payload:=record_value->'message'; message_role:=message_payload->>'role'; message_content:=message_payload->'content'; message_text:=NULL;
  IF message_role IN ('user','assistant') THEN
   IF jsonb_typeof(message_content)='string' THEN message_text:=message_payload->>'content';
   ELSIF jsonb_typeof(message_content)='array' THEN
    SELECT string_agg(block->>'text','' ORDER BY ordinal) INTO message_text FROM jsonb_array_elements(message_content) WITH ORDINALITY AS blocks(block,ordinal) WHERE block->>'type'='text';
   END IF;
  END IF;
  INSERT INTO public.omp_archive_entries(path,seq,part,kind,role,at_ms,text,session_id,cwd,parent)
  VALUES(p_path,p_seq,line_number,record_value->>'type',message_role,
   CASE WHEN record_value->>'timestamp' IS NOT NULL THEN (extract(epoch FROM (record_value->>'timestamp')::timestamptz)*1000)::bigint END,
   message_text,record_value->>'id',record_value->>'cwd',record_value->>'parentSession');
 END LOOP;
END $$;

CREATE OR REPLACE FUNCTION public.omp_archive_backfill(p_path text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE stored_file record; stored_entry record;
BEGIN
 SELECT path,byte_len,mtime_ms,content INTO stored_file FROM public.omp_session_files WHERE path=p_path FOR UPDATE;
 IF NOT FOUND THEN RETURN; END IF;
 DELETE FROM public.omp_archive_entries WHERE path=p_path;
 FOR stored_entry IN SELECT seq,line FROM public.omp_session_files_entries WHERE path=p_path ORDER BY seq LOOP
  PERFORM public.omp_archive_project(p_path,stored_entry.seq,stored_entry.line);
 END LOOP;
 PERFORM public.omp_archive_project(p_path,0,stored_file.content);
 INSERT INTO public.omp_archive_coverage(path,byte_len,mtime_ms,projection_version)
 VALUES(p_path,stored_file.byte_len,stored_file.mtime_ms,public.omp_archive_projection_version())
 ON CONFLICT(path) DO UPDATE SET byte_len=excluded.byte_len,mtime_ms=excluded.mtime_ms,projection_version=excluded.projection_version;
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
 -- Old projection versions and incomplete paths stay incomplete until explicit backfill.
 IF TG_OP='INSERT' THEN
  INSERT INTO public.omp_archive_coverage(path,byte_len,mtime_ms,projection_version)
  VALUES(NEW.path,NEW.byte_len,NEW.mtime_ms,public.omp_archive_projection_version()) ON CONFLICT(path) DO NOTHING;
 END IF;
 UPDATE public.omp_archive_coverage SET byte_len=NEW.byte_len,mtime_ms=NEW.mtime_ms WHERE path=NEW.path;
 RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS omp_archive_entry_changed ON public.omp_session_files_entries;
CREATE TRIGGER omp_archive_entry_changed AFTER INSERT OR UPDATE OR DELETE ON public.omp_session_files_entries
 FOR EACH ROW EXECUTE FUNCTION public.omp_archive_entry_changed();
DROP TRIGGER IF EXISTS omp_archive_file_changed ON public.omp_session_files;
CREATE TRIGGER omp_archive_file_changed AFTER INSERT OR UPDATE OR DELETE ON public.omp_session_files
 FOR EACH ROW EXECUTE FUNCTION public.omp_archive_file_changed();
