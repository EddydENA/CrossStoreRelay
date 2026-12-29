using System;
using Microsoft.Win32;

namespace CrossStoreRelay.Client.Core
{
    /// <summary>
    /// Windows 开机自启辅助工具（写入当前用户 Run 键，无需管理员权限）。
    /// </summary>
    public static class AutoStartHelper
    {
        private const string RunKeyPath = @"Software\Microsoft\Windows\CurrentVersion\Run";
        private const string AppValueName = "CrossStoreRelayClient";

        private static string BuildValueName(string role)
        {
            return string.IsNullOrEmpty(role) ? AppValueName : (AppValueName + "_" + role.Trim().ToLowerInvariant());
        }

        public static bool IsEnabled()
        {
            return IsEnabled("", "");
        }

        public static bool IsEnabled(string role, string expectedExePath)
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(RunKeyPath, false))
                {
                    if (key == null) return false;
                    object val = key.GetValue(BuildValueName(role));
                    if (val == null) return false;
                    string saved = val.ToString().Trim().Trim('"');
                    if (string.IsNullOrEmpty(saved)) return false;
                    if (!string.IsNullOrEmpty(expectedExePath))
                    {
                        return string.Equals(saved, expectedExePath.Trim().Trim('"'), StringComparison.OrdinalIgnoreCase);
                    }
                    return true;
                }
            }
            catch
            {
                return false;
            }
        }

        public static bool SetEnabled(bool enabled, string exePath)
        {
            return SetEnabled("", enabled, exePath);
        }

        public static bool SetEnabled(string role, bool enabled, string exePath)
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(RunKeyPath, true))
                {
                    if (key == null) return false;
                    string valueName = BuildValueName(role);
                    if (enabled)
                    {
                        key.SetValue(valueName, "\"" + exePath + "\"");
                    }
                    else
                    {
                        key.DeleteValue(valueName, false);
                    }
                    return true;
                }
            }
            catch (Exception ex)
            {
                Logger.Warn("设置开机自启失败: " + ex.Message);
                return false;
            }
        }
    }
}
