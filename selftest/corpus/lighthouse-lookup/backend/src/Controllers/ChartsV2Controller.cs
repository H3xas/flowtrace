using System.Threading.Tasks;
using Lighthouse.Api.Handlers;
using Lighthouse.Api.Models;
using Microsoft.AspNetCore.Mvc;

namespace Lighthouse.Api.Controllers
{
    [ApiController]
    [Route("lookup/v2/charts")]
    public class ChartsV2Controller : ControllerBase
    {
        private readonly IRequestHandler<ChartQuery,ChartResult> _handler;

        public ChartsV2Controller(IRequestHandler<ChartQuery,ChartResult> handler)
        {
            _handler = handler;
        }

        [HttpGet]
        public async Task<IActionResult> Find([FromQuery] ChartQuery query)
        {
            var result = await _handler.HandleAsync(query);
            return Ok(result);
        }
    }
}
