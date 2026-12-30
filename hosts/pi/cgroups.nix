{
  boot.kernelParams = [
    "cgroup_enable=memory"
    "swapaccount=1"
  ];

  systemd.settings.Manager = {
    DefaultMemoryAccounting = true;
    DefaultTasksAccounting = true;
  };
}
