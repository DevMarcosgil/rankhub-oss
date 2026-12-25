-- resumable
-- GHL parity lane A (2026-11-13), D-A1-144: several signers on one contract, each with a role, a place in the signing order and
-- their own signing link. Additive: a contract with no rows here signs exactly as before (one signer). Used only while
-- CRM_DOC_MULTI_SIGNER=1 lets staff add signers; rows already made keep working if the flag is turned off.
--   crm_contract_signers        one row per signer; position is the signing order (0 signs first)
--   crm_contract_links.signer_id the signer a link belongs to; NULL = the contract's one-signer link (as before)
CREATE TABLE IF NOT EXISTS crm_contract_signers (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  contract_id BIGINT NOT NULL,
  position INT NOT NULL DEFAULT 0,
  role VARCHAR(60) NOT NULL DEFAULT '',
  name VARCHAR(120) NOT NULL,
  email VARCHAR(190) NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'pending',
  typed_name VARCHAR(120) NULL,
  signature_png MEDIUMBLOB NULL,
  sign_method VARCHAR(10) NULL,
  ip_hash CHAR(64) NULL,
  user_agent VARCHAR(255) NULL,
  signed_at DATETIME(3) NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_contract_signers (workspace_id, project_id, contract_id, position)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
ALTER TABLE crm_contract_links ADD COLUMN signer_id BIGINT NULL;
