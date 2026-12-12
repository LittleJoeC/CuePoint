// Windows Script Host JScript; only a read-only WMI process query.
try {
    if (WScript.Arguments.length !== 2) WScript.Quit(2);
    var prefix = WScript.Arguments.Item(0).replace(/[\\]+$/, '') + '\\';
    prefix = prefix.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    var ownPid = Number(WScript.Arguments.Item(1));
    var locator = new ActiveXObject('WbemScripting.SWbemLocator');
    var services = locator.ConnectServer('.', 'root\\CIMV2');
    var query = "SELECT ProcessId FROM Win32_Process WHERE Name = 'CuePoint.exe' OR ExecutablePath = '" + prefix + "resources\\\\backend\\\\runtime\\\\node.exe' OR ExecutablePath = '" + prefix + "resources\\\\backend\\\\runtime\\\\audio-decoder\\\\ffmpeg.exe' OR ExecutablePath = '" + prefix + "resources\\\\backend\\\\runtime\\\\audio-decoder\\\\ffprobe.exe'";
    var processes = new Enumerator(services.ExecQuery(query));
    for (; !processes.atEnd(); processes.moveNext()) {
        if (Number(processes.item().ProcessId) !== ownPid) WScript.Quit(1);
    }
    WScript.Quit(0);
} catch (error) { WScript.Quit(2); }
