/**
 * .github/workflows/validate.yml: what its pull request comment says (issue #167, review finding E),
 * and that no job that runs the live checks can run without a time limit (review finding H).
 */
const fs = require('fs');
const path = require('path');
const { expect } = require('chai');

const read = name => fs.readFileSync(path.join(__dirname, '../../.github/workflows', name), 'utf8').replace(/\r\n/g, '\n');

describe('validate workflow', () => {
  // Runs the success comment's own script against a fake API, and returns the comment.
  const comment = async (env) => {
    const step = read('validate.yml').split('- name: Comment success')[1].split('- name: Comment failure')[0];
    const script = step.split('script: |\n')[1];
    const posted = [];
    const github = { rest: { issues: { createComment: c => { posted.push(c.body); } } } };
    const context = { sha: 'MERGE', issue: { number: 1 }, repo: { owner: 'o', repo: 'r' }, payload: { pull_request: { head: { sha: 'HEAD' } } } };
    const saved = process.env;
    process.env = { ...saved, UNCHECKED_ONCHAIN: '', UNCHECKED_PACKAGE: '', ...env };
    try {
      await new Function('github', 'context', `return (async () => {${script}\n})()`)(github, context);
    } finally {
      process.env = saved;
    }
    expect(posted).to.have.length(1);
    return posted[0];
  };

  it('says that everything passed only when nothing was left unchecked', async () => {
    expect(await comment({})).to.equal('✅ All validations and tests passed at HEAD (tested merge commit MERGE)! This submission looks good.');
  });

  it('lists what was not checked, as code, instead of saying that everything passed', async () => {
    const body = await comment({ UNCHECKED_ONCHAIN: JSON.stringify(['2 entries (U, C): down\n\n@someone <b>x</b>']), UNCHECKED_PACKAGE: JSON.stringify(['4 token(s) not checked (USDT)']) });
    expect(body).to.not.include('All validations').and.not.include('looks good');
    expect(body).to.include('HEAD').and.include('MERGE');
    // Each on one line, indented by four spaces after a blank line: a Markdown code block.
    expect(body).to.include('\n\n    2 entries (U, C): down @someone <b>x</b>\n    4 token(s) not checked (USDT)\n\n');
  });

  it('comments after a job that hit its time limit, but not for a superseded run (review finding T)', () => {
    const job = read('validate.yml').split('\n  comment:\n')[1];
    expect(job).to.match(/ if: >-\n\s+!cancelled\(\)\n/);
    expect(job).to.include("if: contains(needs.*.result, 'failure') || contains(needs.*.result, 'cancelled')");
  });

  it('gives every job of the workflows that run the live checks a time limit', () => {
    for (const name of ['validate.yml', 'release.yml', 'publish-npm.yml']) {
      const text = read(name);
      const jobs = text.match(/^    runs-on: .*$/gm).length;
      expect(text.match(/^    timeout-minutes: \d+/gm) || [], name).to.have.length(jobs);
    }
  });
});
