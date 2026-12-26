'use strict';

/**
 * A symbol or name as the duplicate checks compare it: any case and spacing, with l, I and 1 as one
 * character, and O and 0. The schemas keep out letters of other alphabets.
 */
function lookAlikeKey(text) {
  return text.toLowerCase().replace(/ /g, '').replace(/[i1]/g, 'l').replace(/0/g, 'o');
}

module.exports = { lookAlikeKey };
