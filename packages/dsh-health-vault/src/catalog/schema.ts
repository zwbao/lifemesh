import type { VaultDatabase } from '../database.ts';

/**
 * An independently versioned, additive extension inside SQLCipher. The v1 PRD
 * schema is unchanged. Older writers keep triggering source invalidation without
 * having to load the catalog plugin. No new columns enter the export queries.
 */
export function installMeasurementSchema(db: VaultDatabase): void {
  db.transaction(() => {
    db.exec(`CREATE TABLE IF NOT EXISTS lm_catalog_control (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1),
      schema_version INTEGER NOT NULL,
      active INTEGER NOT NULL DEFAULT 0,
      paused INTEGER NOT NULL DEFAULT 0,
      checked_at TEXT, problem TEXT
    )`);
    const state = db.prepare('SELECT schema_version FROM lm_catalog_control WHERE singleton=1').get() as {schema_version: number} | undefined;
    // Also provision on existing v1 vaults. Counts and nonces never enter a research export.
    db.exec(`CREATE TABLE IF NOT EXISTS lm_feedback_vocab (
      channel TEXT PRIMARY KEY, version INTEGER NOT NULL, digest TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS lm_signed_vocab (
      channel TEXT PRIMARY KEY REFERENCES lm_feedback_vocab(channel) ON DELETE CASCADE,
      origin TEXT NOT NULL, pin TEXT NOT NULL, signed TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS lm_feedback_outbox (
      profile_id TEXT NOT NULL REFERENCES profiles ON DELETE CASCADE, digest TEXT NOT NULL,
      nonce TEXT NOT NULL, sent INTEGER NOT NULL DEFAULT 0, expires INTEGER NOT NULL,
      PRIMARY KEY(profile_id,digest)
    );
    CREATE TABLE IF NOT EXISTS lm_peer_grants (
      profile_id TEXT PRIMARY KEY REFERENCES profiles ON DELETE CASCADE, scope TEXT NOT NULL, granted_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS lm_peer_identity (
      scope TEXT PRIMARY KEY, private_key BLOB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS lm_local_recipes (
      profile_id TEXT NOT NULL REFERENCES profiles ON DELETE CASCADE, scope TEXT NOT NULL, demand TEXT NOT NULL,
      base TEXT NOT NULL, vocab TEXT NOT NULL, signal TEXT NOT NULL, definition TEXT NOT NULL, expires TEXT NOT NULL,
      PRIMARY KEY(profile_id,scope,demand)
    );
    CREATE TABLE IF NOT EXISTS lm_local_recipe_holds (
      profile_id TEXT NOT NULL, scope TEXT NOT NULL, demand TEXT NOT NULL,
      PRIMARY KEY(profile_id,scope,demand),
      FOREIGN KEY(profile_id,scope,demand) REFERENCES lm_local_recipes(profile_id,scope,demand) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS lm_peer_sent (
      scope TEXT NOT NULL, evidence TEXT NOT NULL, until_day INTEGER NOT NULL, PRIMARY KEY(scope,evidence)
    )`);
    if (state) {
      if (state.schema_version !== 1) throw new Error('This measurement index needs a newer LifeMesh build');
      return;
    }
    db.exec(`
      INSERT INTO lm_catalog_control(singleton,schema_version) VALUES(1,1);
      CREATE TABLE lm_catalog_releases (
        version INTEGER PRIMARY KEY, digest TEXT NOT NULL, signed TEXT NOT NULL,
        cursor INTEGER NOT NULL DEFAULT 0, installed_at TEXT
      );
      CREATE TABLE lm_definition_history (
        id TEXT PRIMARY KEY, revision INTEGER NOT NULL, definition TEXT NOT NULL, retired INTEGER NOT NULL
      );
      CREATE TABLE lm_profile_inputs (
        profile_id TEXT PRIMARY KEY REFERENCES profiles ON DELETE CASCADE, revision INTEGER NOT NULL DEFAULT 1
      );
      INSERT INTO lm_profile_inputs(profile_id) SELECT profile_id FROM profiles;
      CREATE TABLE lm_match_versions (
        match_uid TEXT PRIMARY KEY REFERENCES local_match_results ON DELETE CASCADE, fingerprint TEXT NOT NULL
      );

      CREATE TRIGGER lm_legacy_match AFTER UPDATE OF evaluated_at ON local_match_results BEGIN
        DELETE FROM lm_match_versions WHERE match_uid=NEW.match_uid;
      END;

      -- Bounded, encrypted originals, scoped and deduplicated per family member.
      CREATE TABLE lm_measurement_tables (
        source_id TEXT PRIMARY KEY, profile_id TEXT NOT NULL REFERENCES profiles ON DELETE CASCADE,
        digest TEXT NOT NULL, filename TEXT NOT NULL, original BLOB NOT NULL,
        job_id TEXT NOT NULL UNIQUE REFERENCES ingestion_jobs ON DELETE CASCADE,
        UNIQUE(profile_id,digest)
      );
      -- Updating a fact gets a fresh ordinal. This makes a single high-water
      -- mark sufficient even if facts arrive while a candidate is being built.
      CREATE TABLE lm_measurement_inputs (
        ordinal INTEGER PRIMARY KEY AUTOINCREMENT, profile_id TEXT NOT NULL REFERENCES profiles ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK(kind IN ('fhir','feature','table')), source_id TEXT NOT NULL,
        UNIQUE(kind,source_id)
      );
      CREATE INDEX lm_inputs_profile ON lm_measurement_inputs(profile_id,ordinal);
      CREATE TABLE lm_measurement_projections (
        version INTEGER NOT NULL REFERENCES lm_catalog_releases ON DELETE CASCADE,
        ordinal INTEGER NOT NULL REFERENCES lm_measurement_inputs ON DELETE CASCADE,
        point_count INTEGER NOT NULL, issues_json TEXT NOT NULL, issue_count INTEGER NOT NULL,
        PRIMARY KEY(version,ordinal)
      );
      CREATE INDEX lm_projection_ordinal ON lm_measurement_projections(ordinal);
      CREATE TABLE lm_measurement_points (
        version INTEGER NOT NULL, ordinal INTEGER NOT NULL, profile_id TEXT NOT NULL,
        definition_id TEXT NOT NULL, row_number INTEGER NOT NULL, observed_at TEXT NOT NULL,
        recorded_as TEXT NOT NULL, raw TEXT NOT NULL, raw_unit TEXT, numeric_value REAL, category TEXT,
        quality REAL, tier TEXT NOT NULL, matched_by TEXT NOT NULL,
        CHECK ((numeric_value IS NULL) <> (category IS NULL)),
        PRIMARY KEY(version,ordinal,definition_id,row_number),
        FOREIGN KEY(version,ordinal) REFERENCES lm_measurement_projections ON DELETE CASCADE
      );
      CREATE INDEX lm_series_time ON lm_measurement_points(version,profile_id,definition_id,observed_at);

      INSERT INTO lm_measurement_inputs(profile_id,kind,source_id)
        SELECT profile_id,'fhir',resource_uid FROM fhir_resources WHERE resource_type='Observation' AND is_deleted=0;
      INSERT INTO lm_measurement_inputs(profile_id,kind,source_id)
        SELECT profile_id,'feature',feature_uid FROM omics_quantitative_features;

      CREATE TRIGGER lm_profile_new AFTER INSERT ON profiles BEGIN
        INSERT INTO lm_profile_inputs(profile_id) VALUES(NEW.profile_id);
      END;
      CREATE TRIGGER lm_profile_edit AFTER UPDATE ON profiles BEGIN
        UPDATE lm_profile_inputs SET revision=revision+1 WHERE profile_id=NEW.profile_id;
      END;
    `);

    // All identifiers are constants from this module. Catalog data is only bound as parameters.
    for (const [table, kind, id] of [
      ['fhir_resources', 'fhir', 'resource_uid'],
      ['omics_quantitative_features', 'feature', 'feature_uid'],
      ['lm_measurement_tables', 'table', 'source_id'],
    ] as const) {
      for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
        const current = event === 'DELETE' ? 'OLD' : 'NEW';
        const predicate = kind === 'fhir' ? "WHERE NEW.resource_type='Observation' AND NEW.is_deleted=0" : '';
        const drop = event === 'INSERT' ? '' : `DELETE FROM lm_measurement_inputs WHERE kind='${kind}' AND source_id=OLD.${id};`;
        const add = event === 'DELETE' ? '' : `INSERT INTO lm_measurement_inputs(profile_id,kind,source_id)
          SELECT NEW.profile_id,'${kind}',NEW.${id} ${predicate};`;
        db.exec(`CREATE TRIGGER lm_input_${kind}_${event} AFTER ${event} ON ${table} BEGIN
          ${drop} ${add}
          ${kind === 'table' ? '' : 'UPDATE lm_profile_inputs SET revision=revision+1 WHERE profile_id=' + current + '.profile_id;'}
        END;`);
      }
    }

    for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
      const ref = event === 'DELETE' ? 'OLD' : 'NEW';
      for (const table of ['omics_variants_index', 'omics_datasets', 'provenance_attestations']) {
        db.exec(`CREATE TRIGGER lm_revision_${table}_${event} AFTER ${event} ON ${table} BEGIN
          UPDATE lm_profile_inputs SET revision=revision+1 WHERE profile_id=${ref}.profile_id;
        END;`);
      }
      const referenced = `SELECT resource_uid FROM fhir_resources
        WHERE profile_id=${ref}.profile_id AND resource_type='Observation' AND is_deleted=0
          AND json_extract(fhir_json,'$.specimen.reference')='Specimen/'||${ref}.fhir_id`;
      db.exec(`CREATE TRIGGER lm_specimen_${event} AFTER ${event} ON fhir_resources
        WHEN ${ref}.resource_type='Specimen' BEGIN
        DELETE FROM lm_measurement_inputs WHERE kind='fhir' AND source_id IN (${referenced});
        INSERT INTO lm_measurement_inputs(profile_id,kind,source_id)
          SELECT ${ref}.profile_id,'fhir',resource_uid FROM (${referenced});
      END;`);
    }

    db.exec(`CREATE TRIGGER lm_dataset_context AFTER UPDATE OF sample_type,collection_date,sequencing_platform,provenance_tier ON omics_datasets BEGIN
      DELETE FROM lm_measurement_inputs WHERE kind='feature' AND source_id IN
        (SELECT feature_uid FROM omics_quantitative_features WHERE dataset_id=NEW.dataset_id);
      INSERT INTO lm_measurement_inputs(profile_id,kind,source_id)
        SELECT profile_id,'feature',feature_uid FROM omics_quantitative_features WHERE dataset_id=NEW.dataset_id;
    END;`);
  }).immediate();
}
