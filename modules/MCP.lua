--[[
	MCP App Module

	Bridges Dex++ to a local MCP server over a WebSocket, so an agent can walk
	the instance tree, read and write properties, pull decompiled sources and
	run Luau inside the client.

	Transport is a line of JSON per frame:
		in   {id = <number>, cmd = <string>, args = <table>}
		out  {id = <number>, ok = true, result = <any>}
		     {id = <number>, ok = false, error = <string>, code = <string>}
]]

-- Common Locals
local Main,Lib,Apps,Settings -- Main Containers
local Explorer, Properties, ScriptViewer, SaveInstance, Notebook -- Major Apps
local API,RMD,env,service,plr,create,createSimple -- Main Locals

local function initDeps(data)
	Main = data.Main
	Lib = data.Lib
	Apps = data.Apps
	Settings = data.Settings

	API = data.API
	RMD = data.RMD
	env = data.env
	service = data.service
	plr = data.plr
	create = data.create
	createSimple = data.createSimple
end

local function initAfterMain()
	Explorer = Apps.Explorer
	Properties = Apps.Properties
	ScriptViewer = Apps.ScriptViewer
	SaveInstance = Apps.SaveInstance
	Notebook = Apps.Notebook
end

local function main()
	local MCP = {}

	MCP.Host = "127.0.0.1"
	MCP.Port = 7212
	MCP.Socket = nil
	MCP.Connected = false
	MCP.Retry = 3
	MCP.TreeLimit = 200
	MCP.SourceLimit = 60000
	MCP.ValueDepth = 4
	MCP.Log = {}
	MCP.LogMax = 200

	-- Resolved lazily, never at module load. A service.X lookup goes through
	-- GetService (which parents a new instance into game) and cloneref, and
	-- LoadModules runs main() before Explorer fills its node table -- doing
	-- either here leaves the explorer with nothing but the nil-instances node.
	local function json()
		return service.HttpService
	end

	-- Handles. Weak on both sides so a destroyed instance stays collectable; an
	-- id whose instance is gone reports STALE_HANDLE instead of quietly
	-- resolving to whatever reused the slot.
	local handleToObj = setmetatable({},{__mode = "v"})
	local objToHandle = setmetatable({},{__mode = "k"})
	local nextHandle = 1

	local function handleFor(obj)
		local existing = objToHandle[obj]
		if existing then return existing end

		local id = nextHandle
		nextHandle = id + 1
		handleToObj[id] = obj
		objToHandle[obj] = id
		return id
	end

	local function fail(code,msg,...)
		error({mcp = true, code = code, message = string.format(msg,...)},0)
	end

	local function pathOf(obj)
		local ok,path = pcall(Explorer.GetInstancePath,obj)
		return ok and path or nil
	end

	-- Accepts a handle id, "game", or a Luau path expression such as
	-- game.Workspace.Model or game:GetService("Players").
	local function resolve(ref)
		if ref == nil then fail("BAD_REF","missing instance reference") end

		if type(ref) == "number" then
			local obj = handleToObj[ref]
			if not obj then fail("STALE_HANDLE","handle %d is no longer live",ref) end
			return obj
		end

		if type(ref) == "string" then
			if ref == "game" or ref == "" then return game end

			local chunk,err = env.loadstring("return "..ref)
			if not chunk then fail("BAD_PATH","cannot parse path %q: %s",ref,tostring(err)) end

			local ok,obj = pcall(chunk)
			if not ok then fail("BAD_PATH","path %q errored: %s",ref,tostring(obj)) end
			if typeof(obj) ~= "Instance" then fail("BAD_PATH","path %q is a %s, not an Instance",ref,typeof(obj)) end
			return obj
		end

		fail("BAD_REF","reference must be a handle number or a path string")
	end

	local encodeValue

	local function encodeTable(t,depth)
		if depth <= 0 then return {__t = "table", truncated = true} end

		local isArray = true
		local count = 0
		for k in pairs(t) do
			count = count + 1
			if type(k) ~= "number" then isArray = false end
		end

		if isArray and count == #t then
			local out = {}
			for i = 1,#t do out[i] = encodeValue(t[i],depth - 1) end
			return out
		end

		local out = {}
		for k,v in pairs(t) do
			out[tostring(k)] = encodeValue(v,depth - 1)
		end
		return out
	end

	encodeValue = function(v,depth)
		depth = depth or MCP.ValueDepth
		local t = typeof(v)

		if t == "nil" then return {__t = "nil"} end
		if t == "boolean" or t == "string" then return v end

		if t == "number" then
			if v ~= v then return {__t = "number", special = "nan"} end
			if v == math.huge then return {__t = "number", special = "inf"} end
			if v == -math.huge then return {__t = "number", special = "-inf"} end
			return v
		end

		if t == "Instance" then
			return {
				__t = "Instance",
				handle = handleFor(v),
				class = v.ClassName,
				name = v.Name,
				path = pathOf(v),
			}
		end

		if t == "EnumItem" then
			return {__t = "EnumItem", enum = tostring(v.EnumType), name = v.Name, value = v.Value}
		end
		if t == "Enum" then return {__t = "Enum", name = tostring(v)} end
		if t == "Enums" then return {__t = "Enums"} end

		if t == "Vector2" then return {__t = "Vector2", x = v.X, y = v.Y} end
		if t == "Vector3" then return {__t = "Vector3", x = v.X, y = v.Y, z = v.Z} end
		if t == "Vector2int16" then return {__t = "Vector2int16", x = v.X, y = v.Y} end
		if t == "Vector3int16" then return {__t = "Vector3int16", x = v.X, y = v.Y, z = v.Z} end

		if t == "CFrame" then
			return {
				__t = "CFrame",
				position = {x = v.Position.X, y = v.Position.Y, z = v.Position.Z},
				components = {v:GetComponents()},
			}
		end

		if t == "Color3" then
			return {__t = "Color3", r = v.R, g = v.G, b = v.B, hex = v:ToHex()}
		end
		if t == "BrickColor" then
			return {__t = "BrickColor", name = v.Name, number = v.Number}
		end

		if t == "UDim" then return {__t = "UDim", scale = v.Scale, offset = v.Offset} end
		if t == "UDim2" then
			return {
				__t = "UDim2",
				x = {scale = v.X.Scale, offset = v.X.Offset},
				y = {scale = v.Y.Scale, offset = v.Y.Offset},
			}
		end

		if t == "NumberRange" then return {__t = "NumberRange", min = v.Min, max = v.Max} end
		if t == "Rect" then
			return {
				__t = "Rect",
				min = {x = v.Min.X, y = v.Min.Y},
				max = {x = v.Max.X, y = v.Max.Y},
			}
		end

		if t == "NumberSequence" then
			local keys = {}
			for i,kp in ipairs(v.Keypoints) do
				keys[i] = {time = kp.Time, value = kp.Value, envelope = kp.Envelope}
			end
			return {__t = "NumberSequence", keypoints = keys}
		end

		if t == "ColorSequence" then
			local keys = {}
			for i,kp in ipairs(v.Keypoints) do
				keys[i] = {time = kp.Time, value = encodeValue(kp.Value,1)}
			end
			return {__t = "ColorSequence", keypoints = keys}
		end

		if t == "PhysicalProperties" then
			return {
				__t = "PhysicalProperties",
				density = v.Density,
				friction = v.Friction,
				elasticity = v.Elasticity,
				frictionWeight = v.FrictionWeight,
				elasticityWeight = v.ElasticityWeight,
			}
		end

		if t == "Ray" then
			return {__t = "Ray", origin = encodeValue(v.Origin,1), direction = encodeValue(v.Direction,1)}
		end
		if t == "Faces" then
			return {__t = "Faces", top = v.Top, bottom = v.Bottom, left = v.Left,
				right = v.Right, back = v.Back, front = v.Front}
		end
		if t == "Axes" then
			return {__t = "Axes", x = v.X, y = v.Y, z = v.Z}
		end

		if t == "table" then return encodeTable(v,depth) end

		if t == "function" then return {__t = "function", info = tostring(v)} end

		return {__t = t, str = tostring(v)}
	end

	-- Reverses encodeValue for the subset that makes sense to write back.
	local function decodeValue(v)
		if type(v) ~= "table" then return v end

		local t = v.__t
		if t == nil then return v end

		if t == "nil" then return nil end
		if t == "number" then
			if v.special == "nan" then return 0/0 end
			if v.special == "inf" then return math.huge end
			if v.special == "-inf" then return -math.huge end
			return v.value
		end
		if t == "Instance" then return resolve(v.handle or v.path) end
		if t == "EnumItem" then
			local enumName = v.enum:gsub("^Enum%.","")
			return Enum[enumName][v.name]
		end
		if t == "Vector2" then return Vector2.new(v.x,v.y) end
		if t == "Vector3" then return Vector3.new(v.x,v.y,v.z) end
		if t == "CFrame" then
			if v.components then return CFrame.new(unpack(v.components)) end
			return CFrame.new(v.position.x,v.position.y,v.position.z)
		end
		if t == "Color3" then
			if v.hex then return Color3.fromHex(v.hex) end
			return Color3.new(v.r,v.g,v.b)
		end
		if t == "BrickColor" then return BrickColor.new(v.name) end
		if t == "UDim" then return UDim.new(v.scale,v.offset) end
		if t == "UDim2" then return UDim2.new(v.x.scale,v.x.offset,v.y.scale,v.y.offset) end
		if t == "NumberRange" then return NumberRange.new(v.min,v.max) end
		if t == "Rect" then return Rect.new(v.min.x,v.min.y,v.max.x,v.max.y) end

		fail("BAD_VALUE","cannot decode a %s",tostring(t))
	end

	local function classDataFor(obj)
		local class = obj.ClassName
		local data = API and API.Classes and API.Classes[class]
		if not data then fail("NO_API","no API data for class %s",class) end
		return data
	end

	local function describeInstance(obj)
		local children = obj:GetChildren()
		return {
			handle = handleFor(obj),
			name = obj.Name,
			class = obj.ClassName,
			path = pathOf(obj),
			parent = obj.Parent and handleFor(obj.Parent) or nil,
			childCount = #children,
			isScript = env.isViableDecompileScript and env.isViableDecompileScript(obj) or false,
		}
	end

	local Commands = {}

	function Commands.info()
		local caps = {}
		for _,name in ipairs({"decompile","getscriptbytecode","saveinstance","writefile",
			"readfile","setclipboard","getnilinstances","getloadedmodules","request",
			"gethiddenproperty","sethiddenproperty","loadstring"}) do
			caps[name] = env[name] ~= nil
		end

		return {
			dexVersion = Main.Version,
			executor = Main.Executor or "unknown",
			elevated = Main.Elevated,
			placeId = game.PlaceId,
			jobId = game.JobId,
			gameId = game.GameId,
			localPlayer = plr and plr.Name or nil,
			decompiler = {
				available = env.isdecompile and env.isdecompile() or false,
				usingFallback = env.isdecompilefallback and env.isdecompilefallback() or false,
				fallback = Settings.Decompiler and Settings.Decompiler.DecompilerFallback or nil,
			},
			caps = caps,
			missingEnv = Main.MissingEnv,
		}
	end

	function Commands.root()
		return describeInstance(game)
	end

	function Commands.describe(args)
		return describeInstance(resolve(args.ref))
	end

	function Commands.path(args)
		return {path = pathOf(resolve(args.ref))}
	end

	function Commands.parent(args)
		local obj = resolve(args.ref)
		if not obj.Parent then return {parent = nil} end
		return describeInstance(obj.Parent)
	end

	function Commands.children(args)
		local obj = resolve(args.ref)
		local limit = args.limit or MCP.TreeLimit
		local offset = args.offset or 0
		local filter = args.class

		local all = obj:GetChildren()
		local matched = {}
		for _,child in ipairs(all) do
			if not filter or child:IsA(filter) then
				matched[#matched + 1] = child
			end
		end

		local out = {}
		for i = offset + 1,math.min(offset + limit,#matched) do
			out[#out + 1] = describeInstance(matched[i])
		end

		return {
			children = out,
			total = #matched,
			offset = offset,
			returned = #out,
			truncated = offset + #out < #matched,
		}
	end

	function Commands.tree(args)
		local root = resolve(args.ref)
		local maxDepth = args.depth or 2
		local budget = args.limit or MCP.TreeLimit
		local filter = args.class
		local spent = 0
		local truncated = false

		-- With a class filter, a branch is worth walking if it matches or holds a
		-- match somewhere below it, so ancestors of matches are not pruned away.
		local function worthWalking(child)
			if not filter then return true end
			if child:IsA(filter) then return true end
			return child:FindFirstChildWhichIsA(filter,true) ~= nil
		end

		local function walk(obj,depth)
			local node = describeInstance(obj)
			if depth >= maxDepth then
				if node.childCount > 0 then node.collapsed = true end
				return node
			end

			local kids = {}
			for _,child in ipairs(obj:GetChildren()) do
				if spent >= budget then
					truncated = true
					break
				end
				if worthWalking(child) then
					spent = spent + 1
					kids[#kids + 1] = walk(child,depth + 1)
				end
			end
			if #kids > 0 then node.children = kids end
			return node
		end

		return {tree = walk(root,0), nodesReturned = spent, truncated = truncated}
	end

	function Commands.find(args)
		local query = args.query
		if not query or query == "" then fail("BAD_ARGS","find needs a query") end

		local root = args.ref and resolve(args.ref) or game
		local limit = args.limit or 100
		local byClass = args.class
		local caseSensitive = args.caseSensitive or false
		local needle = caseSensitive and query or query:lower()

		local results = {}
		local scanned = 0
		local truncated = false

		for _,obj in ipairs(root:GetDescendants()) do
			scanned = scanned + 1

			local name = caseSensitive and obj.Name or obj.Name:lower()
			local nameHit = string.find(name,needle,1,true) ~= nil
			local classHit = not byClass or obj:IsA(byClass)

			if nameHit and classHit then
				results[#results + 1] = describeInstance(obj)
				if #results >= limit then
					truncated = true
					break
				end
			end
		end

		return {results = results, scanned = scanned, truncated = truncated}
	end

	function Commands.properties(args)
		local obj = resolve(args.ref)
		local classData = classDataFor(obj)
		local includeHidden = args.includeHidden or false

		local props = {}
		for _,prop in ipairs(classData.Properties) do
			local name = prop.Name
			local hidden = prop.Tags and (prop.Tags.Hidden or prop.Tags.NotScriptable)

			if hidden and not includeHidden then
				-- skipped unless asked for
			else
				local ok,value = pcall(function() return obj[name] end)

				if not ok and includeHidden and env.gethiddenproperty then
					ok,value = pcall(env.gethiddenproperty,obj,name)
				end

				props[#props + 1] = {
					name = name,
					category = prop.Category,
					valueType = prop.ValueType and prop.ValueType.Name or nil,
					readOnly = prop.Tags and prop.Tags.ReadOnly or false,
					hidden = hidden or false,
					readable = ok,
					value = ok and encodeValue(value) or nil,
					error = (not ok) and tostring(value) or nil,
				}
			end
		end

		return {instance = describeInstance(obj), properties = props}
	end

	function Commands.set_property(args)
		local obj = resolve(args.ref)
		local name = args.name
		if not name then fail("BAD_ARGS","set_property needs a name") end

		local value = decodeValue(args.value)

		local ok,err = pcall(function() obj[name] = value end)
		if not ok and env.sethiddenproperty then
			ok,err = pcall(env.sethiddenproperty,obj,name,value)
		end
		if not ok then fail("SET_FAILED","could not set %s: %s",name,tostring(err)) end

		local readOk,now = pcall(function() return obj[name] end)
		return {set = true, name = name, value = readOk and encodeValue(now) or nil}
	end

	function Commands.attributes(args)
		local obj = resolve(args.ref)
		local out = {}
		for name,value in pairs(obj:GetAttributes()) do
			out[name] = encodeValue(value)
		end
		return {attributes = out}
	end

	function Commands.set_attribute(args)
		local obj = resolve(args.ref)
		obj:SetAttribute(args.name,decodeValue(args.value))
		return {set = true, name = args.name}
	end

	function Commands.call_method(args)
		local obj = resolve(args.ref)
		local method = args.method
		if not method then fail("BAD_ARGS","call_method needs a method") end

		local callArgs = {}
		local given = args.args or {}
		for i = 1,#given do callArgs[i] = decodeValue(given[i]) end

		local returned = table.pack(pcall(obj[method],obj,unpack(callArgs,1,#given)))
		if not returned[1] then
			fail("CALL_FAILED","%s:%s() errored: %s",obj.ClassName,method,tostring(returned[2]))
		end

		local out = {}
		for i = 2,returned.n do out[i - 1] = encodeValue(returned[i]) end
		return {returned = out, count = returned.n - 1}
	end

	local function decompileSource(obj)
		if env.isViableDecompileScript and not env.isViableDecompileScript(obj) then
			fail("NOT_DECOMPILABLE",
				"%s is not a client script this executor can decompile (server Scripts cannot be)",
				obj.ClassName)
		end
		if not (env.isdecompile and env.isdecompile()) then
			fail("NO_DECOMPILER","this executor has no decompile and no getscriptbytecode fallback")
		end

		local started = os.clock()
		local ok,src = pcall(env.decompile,obj)
		if not ok or not src then
			fail("DECOMPILE_FAILED","failed to decompile %s: %s",obj:GetFullName(),tostring(src))
		end

		return src,math.floor((os.clock() - started) * 100) / 100
	end

	function Commands.source(args)
		local obj = resolve(args.ref)
		local src,seconds = decompileSource(obj)

		local offset = args.offset or 0
		local limit = args.limit or MCP.SourceLimit
		local total = #src
		local slice = string.sub(src,offset + 1,offset + limit)

		return {
			instance = describeInstance(obj),
			source = slice,
			offset = offset,
			returned = #slice,
			totalChars = total,
			truncated = offset + #slice < total,
			nextOffset = (offset + #slice < total) and (offset + #slice) or nil,
			decompileSeconds = seconds,
		}
	end

	function Commands.bytecode(args)
		local obj = resolve(args.ref)
		if not env.getscriptbytecode then fail("NO_BYTECODE","executor has no getscriptbytecode") end

		local ok,bytes = pcall(env.getscriptbytecode,obj)
		if not ok or not bytes then
			fail("BYTECODE_FAILED","could not get bytecode: %s",tostring(bytes))
		end

		local encoded = bytes
		if base64encode then
			encoded = base64encode(bytes)
		elseif crypt and crypt.base64encode then
			encoded = crypt.base64encode(bytes)
		else
			fail("NO_BASE64","no base64encode available to transport the bytecode")
		end

		return {instance = describeInstance(obj), base64 = encoded, rawLength = #bytes}
	end

	function Commands.script_hash(args)
		local obj = resolve(args.ref)
		if not getscripthash then fail("NO_HASH","executor has no getscripthash") end
		return {hash = getscripthash(obj)}
	end

	function Commands.dump_functions(args)
		local obj = resolve(args.ref)
		local ok,dump = pcall(ScriptViewer.DumpFunctions,obj)
		if not ok then fail("DUMP_FAILED","%s",tostring(dump)) end
		return {dump = encodeValue(dump)}
	end

	function Commands.nil_instances(args)
		if not env.getnilinstances then fail("NO_NIL_INSTANCES","executor has no getnilinstances") end

		local limit = args.limit or MCP.TreeLimit
		local out = {}
		for _,obj in ipairs(env.getnilinstances()) do
			if #out >= limit then break end
			out[#out + 1] = describeInstance(obj)
		end
		return {instances = out}
	end

	function Commands.loaded_modules(args)
		if not env.getloadedmodules then fail("NO_LOADED_MODULES","executor has no getloadedmodules") end

		local limit = args.limit or MCP.TreeLimit
		local out = {}
		for _,obj in ipairs(env.getloadedmodules()) do
			if #out >= limit then break end
			out[#out + 1] = describeInstance(obj)
		end
		return {modules = out}
	end

	function Commands.running_scripts(args)
		if not getrunningscripts then fail("NO_RUNNING_SCRIPTS","executor has no getrunningscripts") end

		local limit = args.limit or MCP.TreeLimit
		local out = {}
		for _,obj in ipairs(getrunningscripts()) do
			if #out >= limit then break end
			out[#out + 1] = describeInstance(obj)
		end
		return {scripts = out}
	end

	function Commands.clipboard(args)
		if not env.setclipboard then fail("NO_CLIPBOARD","executor has no setclipboard") end

		local text = args.text
		if args.ref and not text then text = pathOf(resolve(args.ref)) end
		if not text then fail("BAD_ARGS","clipboard needs text or ref") end

		env.setclipboard(text)
		return {copied = true, length = #text}
	end

	function Commands.write_file(args)
		if not env.writefile then fail("NO_WRITEFILE","executor has no writefile") end
		if not args.path or not args.content then fail("BAD_ARGS","write_file needs path and content") end

		local path = env.parsefile and env.parsefile(args.path) or args.path
		env.writefile(path,args.content)
		return {written = true, path = path, length = #args.content}
	end

	function Commands.save_script(args)
		local obj = resolve(args.ref)
		if not env.writefile then fail("NO_WRITEFILE","executor has no writefile") end

		local src = decompileSource(obj)
		local name = args.path or (env.parsefile(obj:GetFullName()) .. ".lua")
		env.writefile(name,src)
		return {written = true, path = name, length = #src}
	end

	function Commands.save_instance(args)
		if not env.saveinstance then fail("NO_SAVEINSTANCE","executor has no saveinstance") end

		local obj = args.ref and resolve(args.ref) or game
		local fileName = args.path or ("Place_" .. game.PlaceId .. "_{TIMESTAMP}")
		local options = args.options or {}

		local ok,result = pcall(env.saveinstance,obj,fileName,options)
		if not ok then fail("SAVE_FAILED","saveinstance errored: %s",tostring(result)) end
		return {saved = true, path = fileName, result = encodeValue(result)}
	end

	function Commands.selection()
		local out = {}
		for _,node in ipairs(Explorer.Selection.List) do
			if node.Obj then out[#out + 1] = describeInstance(node.Obj) end
		end
		return {selection = out}
	end

	function Commands.set_selection(args)
		local refs = args.refs or {}
		local newSelection = {}

		for _,ref in ipairs(refs) do
			local obj = resolve(ref)
			Explorer.ViewObj(obj)
			local node = nodes[obj]
			if node then newSelection[#newSelection + 1] = node end
		end

		Explorer.Selection:SetTable(newSelection)
		Explorer.Update()
		Explorer.Refresh()
		return {selected = #newSelection}
	end

	function Commands.view(args)
		local obj = resolve(args.ref)
		Explorer.ViewObj(obj)
		return {viewing = describeInstance(obj)}
	end

	function Commands.view_script(args)
		local obj = resolve(args.ref)
		ScriptViewer.ViewScript(obj)
		return {opened = describeInstance(obj)}
	end

	function Commands.run(args)
		local src = args.source
		if not src then fail("BAD_ARGS","run needs source") end
		if not env.loadstring then fail("NO_LOADSTRING","executor has no loadstring") end

		local chunk,err = env.loadstring(src,args.name or "=mcp")
		if not chunk then fail("COMPILE_FAILED","%s",tostring(err)) end

		local output = {}
		local function capture(prefix)
			return function(...)
				local parts = {}
				for i = 1,select("#",...) do parts[i] = tostring(select(i,...)) end
				output[#output + 1] = prefix .. table.concat(parts,"\t")
			end
		end

		local sandbox = setmetatable({
			print = capture(""),
			warn = capture("[warn] "),
		},{__index = getfenv()})
		setfenv(chunk,sandbox)

		local returned = table.pack(pcall(chunk))
		if not returned[1] then
			fail("RUNTIME_ERROR","%s",tostring(returned[2]))
		end

		local values = {}
		for i = 2,returned.n do values[i - 1] = encodeValue(returned[i]) end

		return {output = output, returned = values, count = returned.n - 1}
	end

	function Commands.log(args)
		local limit = args.limit or 50
		local out = {}
		for i = math.max(1,#MCP.Log - limit + 1),#MCP.Log do
			out[#out + 1] = MCP.Log[i]
		end
		return {log = out}
	end

	function Commands.commands()
		local names = {}
		for name in pairs(Commands) do names[#names + 1] = name end
		table.sort(names)
		return {commands = names}
	end

	MCP.Commands = Commands

	local function note(text)
		MCP.Log[#MCP.Log + 1] = ("[%s] %s"):format(os.date("%H:%M:%S"),text)
		if #MCP.Log > MCP.LogMax then table.remove(MCP.Log,1) end
	end

	MCP.Note = note

	local function dispatch(frame)
		local handler = Commands[frame.cmd]
		if not handler then
			return {id = frame.id, ok = false, code = "UNKNOWN_COMMAND",
				error = ("no such command %q"):format(tostring(frame.cmd))}
		end

		local ok,result = pcall(handler,frame.args or {})
		if ok then
			return {id = frame.id, ok = true, result = result}
		end

		if type(result) == "table" and result.mcp then
			return {id = frame.id, ok = false, code = result.code, error = result.message}
		end
		return {id = frame.id, ok = false, code = "ERROR", error = tostring(result)}
	end

	MCP.Dispatch = dispatch

	local function send(payload)
		local http = json()
		local ok,encoded = pcall(http.JSONEncode,http,payload)
		if not ok then
			encoded = http:JSONEncode({
				id = payload.id, ok = false, code = "ENCODE_FAILED",
				error = "result was not JSON-encodable: " .. tostring(encoded),
			})
		end
		MCP.Socket:Send(encoded)
	end

	local function onMessage(raw)
		local http = json()
		local ok,frame = pcall(http.JSONDecode,http,raw)
		if not ok or type(frame) ~= "table" then
			note("dropped a malformed frame")
			return
		end

		note(("%s%s"):format(frame.cmd or "?",frame.args and frame.args.ref and (" " .. tostring(frame.args.ref)) or ""))
		send(dispatch(frame))
	end

	MCP.Disconnect = function()
		if MCP.Socket then
			pcall(function() MCP.Socket:Close() end)
		end
		MCP.Socket = nil
		MCP.Connected = false
	end

	MCP.Connect = function(port)
		if not WebSocket or not WebSocket.connect then
			note("executor has no WebSocket support")
			return false,"no WebSocket in this executor"
		end

		MCP.Port = port or MCP.Port
		local url = ("ws://%s:%d"):format(MCP.Host,MCP.Port)

		local ok,socket = pcall(WebSocket.connect,url)
		if not ok then
			note("connect failed: " .. tostring(socket))
			return false,tostring(socket)
		end

		MCP.Socket = socket
		MCP.Connected = true
		note("connected to " .. url)

		socket.OnMessage:Connect(function(raw)
			task.spawn(onMessage,raw)
		end)

		socket.OnClose:Connect(function()
			MCP.Connected = false
			MCP.Socket = nil
			note("socket closed")
		end)

		send({event = "hello", result = Commands.info()})
		return true
	end

	MCP.Init = function()
		-- Settings.MCP is absent for anyone upgrading from a saved config, so an
		-- explicit false is the only thing that disables autoconnect.
		local config = Settings.MCP
		if config and config.AutoConnect == false then return end
		if config and config.Port then MCP.Port = config.Port end

		task.spawn(function()
			for attempt = 1,MCP.Retry do
				if MCP.Connect() then return end
				task.wait(2 * attempt)
			end
			note("gave up after " .. MCP.Retry .. " attempts; call Apps.MCP.Connect() to retry")
		end)
	end

	return MCP
end

-- TODO: Remove when open source
if gethsfuncs then
	_G.moduleData = {InitDeps = initDeps, InitAfterMain = initAfterMain, Main = main}
else
	return {InitDeps = initDeps, InitAfterMain = initAfterMain, Main = main}
end
