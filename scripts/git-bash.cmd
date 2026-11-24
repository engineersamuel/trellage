@rem Run Git for Windows bash for mise tasks on native Windows.
@rem A bare `bash` from cmd resolves to C:\Windows\System32\bash.exe, which is WSL.
@echo off
setlocal
set "GIT="
for /f "delims=" %%G in ('where git 2^>NUL') do if not defined GIT set "GIT=%%G"
if not defined GIT (
  echo git-bash: git is not on PATH; install Git for Windows 1>&2
  exit /b 1
)
rem git.exe sits in <Git>\cmd, <Git>\bin, or <Git>\<mingw>\bin; bash.exe is <Git>\bin\bash.exe.
set "BASH="
for %%R in ("%GIT%\..\.." "%GIT%\..\..\..") do if not defined BASH if exist "%%~fR\bin\bash.exe" set "BASH=%%~fR\bin\bash.exe"
if not defined BASH (
  echo git-bash: Git Bash not found above %GIT% 1>&2
  exit /b 1
)
"%BASH%" %*
exit /b %errorlevel%
