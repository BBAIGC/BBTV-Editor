'use strict';

function releaseVersionParts(value) {
  if (typeof value !== 'string' || !/^\d+\.\d+\.\d+$/.test(value)) return null;
  const parts = value.split('.').map(Number);
  if (!parts.every(Number.isSafeInteger)) return null;
  // The published 0.1.561 release is the historical first hotfix of 0.1.56.
  return value === '0.1.561' ? [0, 1, 56, 1] : [...parts, 0];
}

function compareReleaseVersions(left, right) {
  const first = releaseVersionParts(left), second = releaseVersionParts(right);
  if (!first || !second) return null;
  for (let index = 0; index < first.length; index++) if (first[index] !== second[index]) return Math.sign(first[index] - second[index]);
  return 0;
}

module.exports = { releaseVersionParts, compareReleaseVersions };
