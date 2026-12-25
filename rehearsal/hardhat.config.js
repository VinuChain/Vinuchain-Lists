// A fork of VinuChain testnet (206). It reads through the driver's read-only proxy.
export default {
  paths: { sources: './no-sources' },
  networks: {
    node: {
      type: 'edr-simulated',
      chainId: 206,
      forking: { url: process.env.FORK_SOURCE, blockNumber: Number(process.env.FORK_BLOCK) },
    },
  },
};
