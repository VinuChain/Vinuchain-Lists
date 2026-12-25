const { expect } = require('chai');
const {
  checkDangerousPatterns,
  validateSolidityFile,
} = require('../../scripts/validators/solidity-validator');

describe('Solidity Validator', () => {
  describe('checkDangerousPatterns', () => {
    it('should detect selfdestruct', () => {
      const code = 'function destroy() { selfdestruct(owner); }';
      const warnings = checkDangerousPatterns(code);
      expect(warnings).to.have.lengthOf.at.least(1);
      expect(warnings[0]).to.include('selfdestruct');
    });

    it('should detect delegatecall', () => {
      const code = 'address(target).delegatecall(data);';
      const warnings = checkDangerousPatterns(code);
      expect(warnings.some(w => w.includes('delegatecall'))).to.be.true;
    });

    it('should detect tx.origin', () => {
      const code = 'require(tx.origin == owner);';
      const warnings = checkDangerousPatterns(code);
      expect(warnings.some(w => w.includes('tx.origin'))).to.be.true;
    });

    it('should return empty array for safe code', () => {
      const code = 'function transfer(address to, uint amount) public { }';
      const warnings = checkDangerousPatterns(code);
      expect(warnings).to.be.empty;
    });
  });

  describe('validateSolidityFile', () => {
    it('should accept valid Solidity file', () => {
      const code = `
        // SPDX-License-Identifier: MIT
        pragma solidity ^0.8.0;

        contract TestContract {
          uint256 public value;
        }
      `;
      const result = validateSolidityFile(code, 'TestContract');
      expect(result.valid).to.be.true;
    });

    it('should reject empty file', () => {
      const result = validateSolidityFile('', 'TestContract');
      expect(result.valid).to.be.false;
      expect(result.error).to.include('empty');
    });

    it('should reject file without pragma', () => {
      const code = `
        contract TestContract {
          uint256 public value;
        }
      `;
      const result = validateSolidityFile(code, 'TestContract');
      expect(result.valid).to.be.false;
      expect(result.error).to.include('pragma');
    });

    it('should reject a pragma that is only in a comment', () => {
      expect(validateSolidityFile('// pragma solidity ^0.8.0;\ncontract TestContract {}', 'TestContract').error)
        .to.include('pragma');
    });

    it('should reject file without matching contract declaration', () => {
      const code = `
        // SPDX-License-Identifier: MIT
        pragma solidity ^0.8.0;

        contract WrongName {
          uint256 public value;
        }
      `;
      const result = validateSolidityFile(code, 'TestContract');
      expect(result.valid).to.be.false;
      expect(result.error).to.include('No declaration found');
    });

    it('should reject a declaration whose name only starts with the expected name', () => {
      for (const name of ['TestContractFactory', 'TestContract_V2', 'TestContract$']) {
        const result = validateSolidityFile(`pragma solidity ^0.8.0; contract ${name} {}`, 'TestContract');
        expect(result.valid, name).to.be.false;
      }
    });

    it('should ignore a declaration in a comment or string, but not one after a string that looks like a comment', () => {
      const check = body => validateSolidityFile(`pragma solidity ^0.8.0;\n${body}`, 'TestContract').valid;
      expect(check('/* contract TestContract {} */ contract Other {}')).to.be.false;
      expect(check('// contract TestContract {}\ncontract Other {}')).to.be.false;
      expect(check('contract Other {} /* contract TestContract {}')).to.be.false;
      expect(check('string constant s = "contract TestContract"; contract Other {}')).to.be.false;
      for (const string of ['"*/*"', "'/*'", '"\\"/*"', "'\\'/*'", '"x\\\n/* y"', '"x\\\r\n/* y"', "'x\\\r\n/* y'"]) {
        expect(check(`string constant s = ${string}; contract /* x */ TestContract {} /* end */`), string).to.be.true;
      }
    });

    it('should stay fast on long hostile input', () => {
      for (const slow of [
        '/*a'.repeat(100000), `"${'\\"'.repeat(100000)}`, `'${"\\'".repeat(100000)}`, 'contract TestContract '.repeat(20000),
      ]) {
        expect(validateSolidityFile(`pragma solidity ^0.8.0;\n${slow}`, 'TestContract').valid).to.be.false;
      }
      expect(validateSolidityFile('pragma solidity '.repeat(30000), 'TestContract').error).to.include('pragma');
    });

    it('should warn about missing SPDX license', () => {
      const code = `
        pragma solidity ^0.8.0;

        contract TestContract {
          uint256 public value;
        }
      `;
      const result = validateSolidityFile(code, 'TestContract');
      expect(result.valid).to.be.true;
      expect(result.warnings.some(w => w.includes('SPDX'))).to.be.true;
    });

    it('should accept an SPDX comment without a space, and warn only about calls to transfer()', () => {
      const warningsFor = body => validateSolidityFile(`//SPDX-License-Identifier: MIT
        pragma solidity ^0.8.0;
        contract TestContract { ${body} }`, 'TestContract').warnings;
      expect(warningsFor('function transfer(address to, uint256 n) public { _transfer(to, n); }')).to.deep.equal([]);
      for (const call of ['to.transfer(1);', 'to.\n transfer(1);']) {
        expect(warningsFor(`function pay(address payable to) public { ${call} }`).join()).to.include('transfer()');
      }
    });

    it('should accept interface declarations', () => {
      const code = `
        // SPDX-License-Identifier: MIT
        pragma solidity ^0.8.0;

        interface TestContract {
          function test() external;
        }
      `;
      const result = validateSolidityFile(code, 'TestContract');
      expect(result.valid).to.be.true;
    });

    it('should accept library declarations', () => {
      const code = `
        // SPDX-License-Identifier: MIT
        pragma solidity ^0.8.0;

        library TestContract {
          function test() internal {}
        }
      `;
      const result = validateSolidityFile(code, 'TestContract');
      expect(result.valid).to.be.true;
    });

    it('should warn about dangerous patterns', () => {
      const code = `
        // SPDX-License-Identifier: MIT
        pragma solidity ^0.8.0;

        contract TestContract {
          function destroy() public {
            selfdestruct(payable(msg.sender));
          }
        }
      `;
      const result = validateSolidityFile(code, 'TestContract');
      expect(result.valid).to.be.true;
      expect(result.warnings.some(w => w.includes('selfdestruct'))).to.be.true;
    });
  });
});
