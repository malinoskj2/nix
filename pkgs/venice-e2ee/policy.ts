export interface Policy {
  measurements: readonly { mrtd: string; rtmr0: string; rtmr1: string; rtmr2: string }[]
  appId: string
  keyProvider: string
  tcbStatuses: readonly string[]
}

// The measurements are recomputed from Dstack's public dstack-nvidia-0.5.15 image and the VM's
// shape, and the app and key provider match what NEAR AI's own API reports. A quote alone only
// proves that some TDX machine made the key; these say it runs NEAR AI's enclave.
export const NEAR_AI: Policy = {
  measurements: [
    {
      mrtd: 'e107136c99ae1745ab299e9462927890b7b1c984d5ef53fa5830584ad4246db663fdf96563b913e9e2471906b26f7aae',
      rtmr0: 'bc122d143ab768565ba5c3774ff5f03a63c89a4df7c1f5ea38d3bd173409d14f8cbdcc36d40e703cccb996a9d9687590',
      rtmr1: '786417fa26b5d90d1289025506055e511ff09fd608f4727bb3cf159279a52af23117b6248024d0b186aceabebf6f86ec',
      rtmr2: '41800152afda682372d33b484e357002e2b179f64b7882e0f0529ad2373ad93898a3b4d3ffb9a433f406b986d4f4f291',
    },
  ],
  appId: '2c0a0c96cb6dbd659bf1446e2f3fce58172ff91b',
  keyProvider:
    '3059301306072a8648ce3d020106082a8648ce3d03010703420004394aaed2c745e6a457cb835f7f47423f57ff3ead71b92abff6bdc14d905b319f2e13961b42c50740dae4498d9c51dd7a2e227660c9e5c504083cda06b6c11682',
  tcbStatuses: ['UpToDate'],
}
