const { expect } = require('chai');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '../..');

function validate(env = {}) {
  try {
    return execFileSync('node', ['scripts/validate.js'], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, ...env },
    });
  } catch (error) {
    console.log(error.stdout);
    throw error;
  }
}

const directories = dir => fs.readdirSync(dir).filter(f => fs.statSync(path.join(dir, f)).isDirectory());

describe('Full Validation Integration Tests', function () {
  // Each full validation run is slow; 10 s timed out once under parallel load.
  this.timeout(60000);

  describe('human-readable output', () => {
    let output;
    before(() => {
      output = validate();
    });

    it('should validate every token without errors', () => {
      const tokens = directories(path.join(ROOT, 'tokens'));
      expect(tokens).to.not.be.empty;
      expect(output).to.include(`Total tokens validated: ${tokens.length}`);
      expect(output).to.include('Errors: 0');
    });

    it('should validate every contract', () => {
      const contracts = path.join(ROOT, 'contracts');
      const projects = directories(contracts);
      const count = projects.reduce((sum, slug) => {
        const info = JSON.parse(fs.readFileSync(path.join(contracts, slug, 'info.json'), 'utf8'));
        return sum + info.contracts.length;
      }, 0);
      expect(output).to.include(`Total projects validated: ${projects.length}`);
      expect(output).to.include(`Total contract files validated: ${count}`);
    });
  });

  it('should support JSON output format', () => {
    const hasJsonLine = validate({ LOG_FORMAT: 'json' }).split('\n').some(line => {
      try {
        const parsed = JSON.parse(line);
        return parsed.level && parsed.message;
      } catch {
        return false;
      }
    });
    expect(hasJsonLine).to.be.true;
  });
});
