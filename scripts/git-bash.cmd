@rem Run Git for Windows bash for mise tasks on native Windows.
@rem A bare `bash` from cmd resolves to C:\Windows\System32\bash.exe, which is WSL.
@echo off
setlocal
set "EXEC="
for /f "delims=" %%E in ('git --exec-path 2^>NUL') do if not defined EXEC set "EXEC=%%E"
if not defined EXEC (
  echo git-bash: git is not on PATH; install Git for Windows 1>&2
  exit /b 1
)
rem git's exec path is <Git>\<mingw>\libexec\git-core, also behind shims (Scoop); bash.exe is <Git>\bin\bash.exe.
set "BASH="
for %%R in ("%EXEC%\..\..\.." "%EXEC%\..\.." "%EXEC%\..\..\..\..") do if not defined BASH if exist "%%~fR\bin\bash.exe" set "BASH=%%~fR\bin\bash.exe"
if not defined BASH (
  echo git-bash: Git Bash not found above %EXEC% 1>&2
  exit /b 1
)
"%BASH%" %*
exit /b %errorlevel%
